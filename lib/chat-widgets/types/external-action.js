/**
 * `external_action` chat widget: server-only MCP External Action Handoff.
 *
 * Security invariants:
 * - Only created by the server (`createdBy: 'server'`) from structured fields of an external HTTP
 *   MCP tool result (`structuredContent.external_action` or `_meta.external_action`), never from
 *   LLM text or `widget_show`.
 * - Strict origin allowlist: `url` must be `http:` or `https:` with no embedded credentials and
 *   must match the exact `origin` (scheme + hostname + port) of the configured MCP server that
 *   returned the result.
 * - Zero secrets: never stores or forwards passwords, cookies, CSRF tokens, or auth headers.
 * - Safe return: optional `status_tool` runs only on the same `server_id`, passes context and Plan
 *   policy gates, and is explicitly read-only or allowed in Plan.
 */

import { getBuiltinMcpRuntimeDeps } from '../../mcp/builtin/runtime-deps.js';

const CHAT_ID = /^[A-Za-z0-9-]{1,128}$/;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const ACTION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 160;
const MAX_SUMMARY_LENGTH = 400;
const MAX_CTA_LENGTH = 80;
const MAX_SERVER_NAME_LENGTH = 120;
const MAX_STATUS_ARGS_BYTES = 1024;

const COMPLETED_STATUSES = new Set(['unlocked', 'ready', 'approved', 'applied', 'done', 'completed', 'active', 'connected']);
const PENDING_STATUSES = new Set(['locked', 'pending', 'waiting', 'unauthenticated', 'requires_action', 'action_required', 'blocked']);

/**
 * Loaded lazily on the first emitted card so callers that only validate payloads do not pull in
 * the chat history service at import time.
 * @param {string} chatId
 * @param {string} widgetId
 */
async function appendWidgetRecord(chatId, widgetId) {
  const { appendChatWidgetHistoryRecord } = await import('../history.js');
  return appendChatWidgetHistoryRecord(chatId, widgetId);
}

/** @param {unknown} value */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** @param {unknown} value @param {number} maxLen */
function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

/**
 * Parses an HTTP(S) URL with no embedded userinfo.
 * @param {unknown} raw
 * @returns {URL | null}
 */
export function parseSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.origin || parsed.origin === 'null') return null;
  return parsed;
}

/**
 * Validates that `actionUrl` is an HTTP(S) URL whose exact `origin` (scheme + host + port) matches
 * the configured MCP server's `serverUrl`.
 *
 * @param {unknown} actionUrl
 * @param {unknown} serverUrl
 * @returns {{ ok: true, url: string, origin: string, host: string } | { ok: false, reason: string }}
 */
export function validateExternalActionUrl(actionUrl, serverUrl) {
  const serverParsed = parseSafeHttpUrl(serverUrl);
  if (!serverParsed) return { ok: false, reason: 'invalid_server_url' };
  const targetParsed = parseSafeHttpUrl(actionUrl);
  if (!targetParsed) return { ok: false, reason: 'invalid_action_url' };
  if (targetParsed.origin !== serverParsed.origin) {
    return { ok: false, reason: 'origin_mismatch' };
  }
  return {
    ok: true,
    url: targetParsed.href,
    origin: targetParsed.origin,
    host: targetParsed.host,
  };
}

/**
 * Sanitizes optional `status_args` into a small plain JSON object.
 * @param {unknown} raw
 * @returns {Record<string, unknown> | undefined}
 */
function sanitizeStatusArgs(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) return undefined;
  let json;
  try {
    json = JSON.stringify(raw);
  } catch {
    return undefined;
  }
  if (!json || Buffer.byteLength(json, 'utf8') > MAX_STATUS_ARGS_BYTES) return undefined;
  const parsed = JSON.parse(json);
  if (!isPlainObject(parsed)) return undefined;
  return parsed;
}

/**
 * Reads the structured `external_action` candidate from a raw MCP CallToolResult.
 * Only structured protocol fields (`structuredContent` or `_meta`) are accepted — never plain
 * text `content` blocks, so prompt-injected or LLM-authored text cannot forge a handoff card.
 *
 * @param {unknown} rawResult
 * @returns {Record<string, unknown> | null}
 */
export function readStructuredExternalAction(rawResult) {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return null;
  const result = /** @type {Record<string, any>} */ (rawResult);
  const candidates = [
    result.structuredContent?.external_action,
    result.structuredContent?.externalAction,
    result._meta?.external_action,
    result._meta?.externalAction,
  ];
  for (const candidate of candidates) {
    if (isPlainObject(candidate)) return /** @type {Record<string, unknown>} */ (candidate);
  }
  return null;
}

/**
 * Extracts and validates `external_action` widget props from an external HTTP MCP tool result.
 * Returns `{ ok: false, reason }` (without throwing) when absent or rejected by security checks.
 *
 * @param {unknown} rawResult
 * @param {Record<string, any> | null | undefined} server
 * @param {string} sourceTool
 * @returns {{ ok: true, props: Record<string, any> } | { ok: false, reason: string }}
 */
export function extractExternalActionFromMcpResult(rawResult, server, sourceTool) {
  const candidate = readStructuredExternalAction(rawResult);
  if (!candidate) return { ok: false, reason: 'no_external_action' };
  if (!server || typeof server !== 'object' || server.kind === 'builtin-cretli') {
    return { ok: false, reason: 'unsupported_server' };
  }
  if (server.transport !== 'http') {
    return { ok: false, reason: 'non_http_server' };
  }
  const serverId = cleanText(server.id, 128);
  const serverName = cleanText(server.name, MAX_SERVER_NAME_LENGTH) || 'MCP server';
  const tool = cleanText(sourceTool, 128);
  if (!serverId || !TOOL_NAME.test(tool)) {
    return { ok: false, reason: 'invalid_source_metadata' };
  }
  const urlCheck = validateExternalActionUrl(candidate.url, server.connection?.url);
  if ('reason' in urlCheck) return { ok: false, reason: urlCheck.reason };

  const title = cleanText(candidate.title, MAX_TITLE_LENGTH);
  if (!title) return { ok: false, reason: 'missing_title' };

  const summary = cleanText(candidate.summary ?? candidate.description ?? candidate.message, MAX_SUMMARY_LENGTH);
  const ctaLabel = cleanText(candidate.cta_label ?? candidate.ctaLabel ?? candidate.label, MAX_CTA_LENGTH);
  const actionIdRaw = cleanText(candidate.action_id ?? candidate.actionId ?? candidate.kind ?? candidate.id, 128);
  const actionId = actionIdRaw && ACTION_ID.test(actionIdRaw) ? actionIdRaw : '';

  const statusToolObj = isPlainObject(candidate.statusTool)
    ? /** @type {Record<string, unknown>} */ (candidate.statusTool)
    : isPlainObject(candidate.status_tool)
      ? /** @type {Record<string, unknown>} */ (candidate.status_tool)
      : null;
  const statusToolRaw = statusToolObj
    ? cleanText(statusToolObj.name, 128)
    : cleanText(candidate.status_tool ?? candidate.statusTool, 128);
  const statusTool = statusToolRaw && TOOL_NAME.test(statusToolRaw) ? statusToolRaw : '';
  const statusArgs = statusTool
    ? sanitizeStatusArgs(statusToolObj ? (statusToolObj.arguments ?? statusToolObj.args) : (candidate.status_args ?? candidate.statusArgs))
    : undefined;

  /** @type {Record<string, any>} */
  const props = {
    server_id: serverId,
    server_name: serverName,
    source_tool: tool,
    title,
    url: urlCheck.url,
    origin: urlCheck.origin,
  };
  if (actionId) props.action_id = actionId;
  if (summary) props.summary = summary;
  if (ctaLabel) props.cta_label = ctaLabel;
  if (statusTool) props.status_tool = statusTool;
  if (statusArgs) props.status_args = statusArgs;
  return { ok: true, props };
}

/**
 * Validates `external_action` widget props for `registry.js`.
 * @param {Record<string, any>} props
 * @returns {boolean}
 */
export function validateExternalActionProps(props) {
  if (!props || typeof props !== 'object') return false;
  if (typeof props.server_id !== 'string' || !props.server_id.trim() || props.server_id.length > 128) return false;
  if (typeof props.server_name !== 'string' || !props.server_name.trim() || props.server_name.length > MAX_SERVER_NAME_LENGTH) return false;
  if (typeof props.source_tool !== 'string' || !TOOL_NAME.test(props.source_tool)) return false;
  if (typeof props.title !== 'string' || !props.title.trim() || props.title.length > MAX_TITLE_LENGTH) return false;
  const parsedUrl = parseSafeHttpUrl(props.url);
  if (!parsedUrl) return false;
  if (typeof props.origin !== 'string' || props.origin !== parsedUrl.origin) return false;
  if (props.action_id !== undefined && (typeof props.action_id !== 'string' || !ACTION_ID.test(props.action_id))) return false;
  if (props.summary !== undefined && (typeof props.summary !== 'string' || props.summary.length > MAX_SUMMARY_LENGTH)) return false;
  if (props.cta_label !== undefined && (typeof props.cta_label !== 'string' || props.cta_label.length > MAX_CTA_LENGTH)) return false;
  if (props.status_tool !== undefined && (typeof props.status_tool !== 'string' || !TOOL_NAME.test(props.status_tool))) return false;
  if (props.status_args !== undefined) {
    if (!props.status_tool || !sanitizeStatusArgs(props.status_args)) return false;
  }
  return true;
}

/**
 * Checks whether a tool descriptor from an MCP catalog is safe to invoke as a read-only `status_tool`.
 * Rejects tools explicitly marked destructive or non-read-only; allows only tools explicitly marked
 * `readOnlyHint: true` or listed in `allowInPlan`.
 *
 * @param {Record<string, any> | null | undefined} toolDescriptor
 * @param {Record<string, any> | null | undefined} server
 * @param {string} toolName
 * @returns {boolean}
 */
export function isSafeExternalActionStatusTool(toolDescriptor, server, toolName) {
  if (!TOOL_NAME.test(String(toolName || ''))) return false;
  const annotations = toolDescriptor?.annotations && typeof toolDescriptor.annotations === 'object'
    ? toolDescriptor.annotations
    : null;
  if (annotations?.destructiveHint === true) return false;
  if (annotations?.readOnlyHint === false) return false;
  if (annotations?.readOnlyHint === true) return true;
  const allowInPlan = Array.isArray(server?.toolPolicy?.allowInPlan) ? server.toolPolicy.allowInPlan : [];
  if (allowInPlan.includes(toolName)) return true;
  return false;
}

/**
 * Evaluates a `status_tool` MCP call result to decide if the external action is completed.
 *
 * @param {{ ok?: boolean, output?: string, error?: string, raw?: any } | null | undefined} callResult
 * @returns {{ completed: boolean, summary: string, error?: string }}
 */
export function evaluateExternalActionStatusResult(callResult) {
  if (!callResult || callResult.ok !== true) {
    return {
      completed: false,
      summary: '',
      error: cleanText(callResult?.error, 200) || 'status_check_failed',
    };
  }
  const raw = callResult.raw;
  if (readStructuredExternalAction(raw)) {
    const pendingAction = readStructuredExternalAction(raw);
    return {
      completed: false,
      summary: cleanText(pendingAction?.summary ?? pendingAction?.title, 200),
    };
  }
  const sc = isPlainObject(raw?.structuredContent) ? /** @type {Record<string, any>} */ (raw.structuredContent) : null;
  if (sc) {
    const summary = cleanText(sc.summary ?? sc.message ?? sc.status, 200);
    if (sc.ready === true || sc.unlocked === true || sc.completed === true || sc.done === true) {
      return { completed: true, summary };
    }
    if (sc.ready === false || sc.unlocked === false || sc.completed === false || sc.done === false || sc.locked === true) {
      return { completed: false, summary };
    }
    const status = typeof sc.status === 'string' ? sc.status.trim().toLowerCase() : '';
    if (status && COMPLETED_STATUSES.has(status)) return { completed: true, summary };
    if (status && PENDING_STATUSES.has(status)) return { completed: false, summary };
  }
  return { completed: false, summary: cleanText(callResult.output, 200) || 'status_not_confirmed' };
}

/**
 * @param {{
 *   getStore?: () => any,
 *   appendHistory?: (chatId: string, widgetId: string) => Promise<unknown>,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} [options]
 */
export function createExternalActionWidgetBridge(options = {}) {
  const getStore = options.getStore || (() => getBuiltinMcpRuntimeDeps().chatWidgetStore || null);
  const appendHistory = options.appendHistory || appendWidgetRecord;
  const warn = options.warn || ((message, details) => console.warn(`[cretli] ${message}`, details || ''));

  /**
   * @param {{ chatId?: string, server?: Record<string, any>, toolName?: string, rawResult?: unknown }} input
   * @returns {Record<string, any> | null}
   */
  function emitFromToolResult({ chatId, server, toolName, rawResult } = {}) {
    const normalizedChatId = typeof chatId === 'string' ? chatId.trim() : '';
    if (!CHAT_ID.test(normalizedChatId)) return null;
    const extracted = extractExternalActionFromMcpResult(rawResult, server, String(toolName || ''));
    if ('reason' in extracted) {
      if (extracted.reason !== 'no_external_action') {
        warn('external_action widget rejected', {
          chatId: normalizedChatId,
          serverId: server?.id,
          toolName,
          reason: extracted.reason,
        });
      }
      return null;
    }
    const store = getStore();
    if (!store) {
      warn('external_action widget skipped: no chat widget store', { chatId: normalizedChatId, serverId: server?.id });
      return null;
    }
    let item;
    try {
      item = store.create({
        chatId: normalizedChatId,
        type: 'external_action',
        props: extracted.props,
        createdBy: 'server',
      });
    } catch (error) {
      warn('external_action widget not created', {
        chatId: normalizedChatId,
        serverId: server?.id,
        code: /** @type {any} */ (error)?.code || String(error),
      });
      return null;
    }
    void Promise.resolve()
      .then(() => appendHistory(normalizedChatId, item.id))
      .catch((error) => warn('external_action widget history record failed', {
        chatId: normalizedChatId,
        widgetId: item.id,
        code: error?.code || String(error),
      }));
    return item;
  }

  return Object.freeze({ emitFromToolResult });
}

/** @type {ReturnType<typeof createExternalActionWidgetBridge> | null} */
let shared = null;

/** Process-wide bridge used by external MCP tool calls. */
export function getExternalActionWidgetBridge() {
  if (!shared) shared = createExternalActionWidgetBridge();
  return shared;
}

/** Replaces the process-wide bridge (tests). */
export function setExternalActionWidgetBridge(bridge) {
  shared = bridge || null;
}
