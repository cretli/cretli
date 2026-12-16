/**
 * Host side of the MCP Apps JSON-RPC bridge (spec `2026-01-26`, docs/mcp-apps.md "Front").
 * Pure logic with injected I/O, so Node tests can drive it without a DOM: `send` posts one
 * message to the sandbox proxy, `handlers` reach Cretli (composer, tool route, link dialog).
 */

export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

/** JSON-RPC error codes the host answers with. */
export const MCP_APP_ERRORS = Object.freeze({
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  /** The host refused the request (tool not visible to the app, link declined, no composer). */
  NOT_ALLOWED: -32001,
  /** The View is no longer live (torn down, widget done or expired). */
  CLOSED: -32002,
});

export const MCP_APP_DISPLAY_MODES = Object.freeze(['inline', 'fullscreen']);

const DEFAULT_TEARDOWN_TIMEOUT_MS = 2000;

class BridgeError extends Error {
  /**
   * @param {number} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * @param {number} code
 * @param {string} message
 */
export function bridgeError(code, message) {
  return new BridgeError(code, message);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Text of a `ui/message` content (one block or an array of blocks); only `text` blocks count.
 * @param {unknown} content
 */
export function messageText(content) {
  const blocks = Array.isArray(content) ? content : [content];
  return blocks
    .filter((block) => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => /** @type {{ text: string }} */ (block).text)
    .join('\n')
    .trim();
}

/**
 * Tool result as a `CallToolResult`. Managed harness events carry `{ output, ok }`; a full
 * MCP result (`content[]`) is passed through.
 * @param {unknown} result
 */
export function toCallToolResult(result) {
  if (isRecord(result) && Array.isArray(result.content) && !('output' in result) && !('ok' in result)) return result;
  if (isRecord(result) && ('output' in result || 'ok' in result)) {
    const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output ?? '');
    return {
      content: Array.isArray(result.content) ? result.content : [{ type: 'text', text }],
      ...(Object.prototype.hasOwnProperty.call(result, 'structuredContent') ? { structuredContent: result.structuredContent } : {}),
      ...(typeof result.isError === 'boolean' ? { isError: result.isError } : result.ok === false ? { isError: true } : {}),
    };
  }
  if (typeof result === 'string') return { content: [{ type: 'text', text: result }] };
  return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] };
}

/**
 * Whether the View may call this tool according to the host's tool list: `true`/`false` when
 * the tool is listed, `undefined` when unknown (the server route then decides). MCP Apps default
 * visibility is `["model", "app"]`.
 *
 * @param {Array<{ name?: unknown, visibility?: unknown }> | null | undefined} tools
 * @param {string} name
 */
export function isToolAllowedForApp(tools, name) {
  if (!Array.isArray(tools)) return undefined;
  const tool = tools.find((row) => row && row.name === name);
  if (!tool) return undefined;
  if (!Array.isArray(tool.visibility) || tool.visibility.length === 0) return true;
  return tool.visibility.includes('app');
}

/**
 * Only absolute http(s) links may leave the sandbox.
 * @param {unknown} url
 */
export function normalizeOpenLinkUrl(url) {
  if (typeof url !== 'string' || url.length > 4096) return '';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/**
 * @typedef {{
 *   callTool?: (params: { name: string, arguments: Record<string, unknown> }) => Promise<Record<string, unknown>>,
 *   isToolAllowed?: (name: string) => boolean | undefined,
 *   message?: (params: { role: string, text: string }) => Promise<void> | void,
 *   openLink?: (url: string) => Promise<boolean> | boolean,
 *   requestDisplayMode?: (mode: string) => Promise<string> | string,
 *   updateModelContext?: (params: Record<string, unknown>) => void,
 *   sizeChanged?: (params: { width?: number, height?: number }) => void,
 *   initialized?: () => void,
 *   log?: (params: unknown) => void,
 * }} McpAppBridgeHandlers
 */

export class McpAppHostBridge {
  /**
   * @param {{
   *   send: (message: Record<string, unknown>) => void,
   *   hostInfo?: { name: string, version: string },
   *   getHostContext: () => Record<string, unknown>,
   *   toolInput?: unknown,
   *   toolResult?: unknown,
   *   handlers?: McpAppBridgeHandlers,
   *   setTimer?: (fn: () => void, ms: number) => unknown,
   *   clearTimer?: (handle: unknown) => void,
   * }} options
   */
  constructor(options) {
    this._send = options.send;
    this._hostInfo = options.hostInfo || { name: 'Cretli', version: '1' };
    this._getHostContext = options.getHostContext;
    this._handlers = options.handlers || {};
    this._setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this._clearTimer = options.clearTimer || ((handle) => clearTimeout(/** @type {any} */ (handle)));
    /** @type {unknown} */
    this._toolInput = options.toolInput;
    /** @type {unknown} */
    this._toolResult = options.toolResult;
    this.initialized = false;
    this.closed = false;
    this._toolInputSent = false;
    this._toolResultSent = false;
    this._nextId = 1;
    /** @type {Map<number, { resolve: (value: any) => void, reject: (error: any) => void }>} */
    this._pending = new Map();
    /** @type {Record<string, unknown> | null} */
    this.modelContext = null;
  }

  /**
   * Handles one message from the View (request, notification or response).
   * @param {unknown} message
   * @returns {Promise<void>}
   */
  async handleMessage(message) {
    if (!isRecord(message) || message.jsonrpc !== '2.0') return;
    const msg = /** @type {Record<string, any>} */ (message);
    if (typeof msg.method !== 'string') {
      this._settleResponse(msg);
      return;
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (!isRequest) {
      this._onNotification(msg.method, msg.params);
      return;
    }
    try {
      const result = await this._onRequest(msg.method, isRecord(msg.params) ? msg.params : {});
      this._post({ jsonrpc: '2.0', id: msg.id, result: result ?? {} });
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : MCP_APP_ERRORS.INTERNAL;
      const text = error instanceof Error && error.message ? error.message : 'Request failed';
      this._post({ jsonrpc: '2.0', id: msg.id, error: { code, message: text } });
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, any>} params
   */
  async _onRequest(method, params) {
    if (method === 'ui/initialize') {
      return {
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        hostInfo: this._hostInfo,
        hostCapabilities: {
          openLinks: {},
          serverTools: {},
          logging: {},
          message: { text: {} },
          updateModelContext: { text: {}, structuredContent: {} },
        },
        hostContext: this._getHostContext(),
      };
    }
    if (method === 'ping') return {};
    if (this.closed) throw bridgeError(MCP_APP_ERRORS.CLOSED, 'The View is no longer live');
    const handlers = this._handlers;
    switch (method) {
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        if (!name) throw bridgeError(MCP_APP_ERRORS.INVALID_PARAMS, 'tools/call needs a tool name');
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!isRecord(args)) throw bridgeError(MCP_APP_ERRORS.INVALID_PARAMS, 'tools/call arguments must be an object');
        if (handlers.isToolAllowed?.(name) === false) {
          throw bridgeError(MCP_APP_ERRORS.NOT_ALLOWED, `Tool "${name}" is not available to this View (its visibility does not include "app")`);
        }
        if (!handlers.callTool) throw bridgeError(MCP_APP_ERRORS.NOT_ALLOWED, 'This View cannot call tools');
        return handlers.callTool({ name, arguments: /** @type {Record<string, unknown>} */ (args) });
      }
      case 'ui/message': {
        const text = messageText(params.content);
        if (!text) throw bridgeError(MCP_APP_ERRORS.INVALID_PARAMS, 'ui/message needs text content');
        if (!handlers.message) throw bridgeError(MCP_APP_ERRORS.NOT_ALLOWED, 'Messages are not available');
        await handlers.message({ role: typeof params.role === 'string' ? params.role : 'user', text });
        return {};
      }
      case 'ui/open-link': {
        const url = normalizeOpenLinkUrl(params.url);
        if (!url) throw bridgeError(MCP_APP_ERRORS.INVALID_PARAMS, 'ui/open-link needs an http(s) url');
        const opened = handlers.openLink ? await handlers.openLink(url) : false;
        return opened ? {} : { isError: true };
      }
      case 'ui/request-display-mode': {
        const requested = typeof params.mode === 'string' ? params.mode : '';
        const current = String(this._getHostContext().displayMode || 'inline');
        if (!MCP_APP_DISPLAY_MODES.includes(requested) || !handlers.requestDisplayMode) return { mode: current };
        const mode = await handlers.requestDisplayMode(requested);
        return { mode: MCP_APP_DISPLAY_MODES.includes(mode) ? mode : current };
      }
      case 'ui/update-model-context': {
        this.modelContext = { ...params };
        handlers.updateModelContext?.(this.modelContext);
        return {};
      }
      default:
        throw bridgeError(MCP_APP_ERRORS.METHOD_NOT_FOUND, `Method not supported: ${method}`);
    }
  }

  /**
   * @param {string} method
   * @param {unknown} params
   */
  _onNotification(method, params) {
    const record = isRecord(params) ? /** @type {Record<string, any>} */ (params) : {};
    if (method === 'ui/notifications/initialized') {
      if (this.initialized) return;
      this.initialized = true;
      this._handlers.initialized?.();
      this._flushToolData();
      return;
    }
    if (method === 'ui/notifications/size-changed') {
      const width = Number(record.width);
      const height = Number(record.height);
      this._handlers.sizeChanged?.({
        ...(Number.isFinite(width) && width > 0 ? { width } : {}),
        ...(Number.isFinite(height) && height > 0 ? { height } : {}),
      });
      return;
    }
    if (method === 'notifications/message') this._handlers.log?.(params);
  }

  /** @param {Record<string, any>} msg */
  _settleResponse(msg) {
    const pending = this._pending.get(msg.id);
    if (!pending) return;
    this._pending.delete(msg.id);
    if (msg.error) pending.reject(msg.error);
    else pending.resolve(msg.result);
  }

  _flushToolData() {
    if (!this.initialized || this.closed) return;
    if (this._toolInput !== undefined && !this._toolInputSent) {
      this._toolInputSent = true;
      this.notify('ui/notifications/tool-input', { arguments: isRecord(this._toolInput) ? this._toolInput : {} });
    }
    if (this._toolResult !== undefined && !this._toolResultSent) {
      this._toolResultSent = true;
      this.notify('ui/notifications/tool-result', toCallToolResult(this._toolResult));
    }
  }

  /**
   * Late tool data (a result that arrives after the View started).
   * @param {{ toolInput?: unknown, toolResult?: unknown }} data
   */
  setToolData(data) {
    if (data.toolInput !== undefined && !this._toolInputSent) this._toolInput = data.toolInput;
    if (data.toolResult !== undefined && !this._toolResultSent) this._toolResult = data.toolResult;
    this._flushToolData();
  }

  /**
   * Sends the changed host context fields (theme, styles, locale, display mode, …).
   * @param {Record<string, unknown>} changes
   */
  hostContextChanged(changes) {
    if (!this.initialized || this.closed || !changes || !Object.keys(changes).length) return;
    this.notify('ui/notifications/host-context-changed', changes);
  }

  /**
   * @param {string} method
   * @param {unknown} params
   */
  notify(method, params) {
    this._post({ jsonrpc: '2.0', method, params: params ?? {} });
  }

  /**
   * Host → View request with a timeout; resolves with the result or rejects.
   * @param {string} method
   * @param {unknown} params
   * @param {number} timeoutMs
   */
  request(method, params, timeoutMs) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = this._setTimer(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this._pending.set(id, {
        resolve: (value) => { this._clearTimer(timer); resolve(value); },
        reject: (error) => { this._clearTimer(timer); reject(error); },
      });
      this._post({ jsonrpc: '2.0', id, method, params: params ?? {} });
    });
  }

  /**
   * Asks the View to release its resources (`ui/resource-teardown`) and closes the bridge:
   * further View requests are refused with `CLOSED`. Resolves after the answer or the timeout.
   * @param {{ reason?: string, timeoutMs?: number }} [options]
   */
  async teardown(options = {}) {
    if (this.closed) return;
    const wasInitialized = this.initialized;
    this.closed = true;
    if (!wasInitialized) return;
    try {
      await this.request('ui/resource-teardown', { reason: options.reason || 'closed' }, options.timeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS);
    } catch {
      // A View that does not answer is removed anyway.
    }
  }

  /** @param {Record<string, unknown>} message */
  _post(message) {
    try { this._send(message); } catch { /* The frame may already be gone. */ }
  }
}
