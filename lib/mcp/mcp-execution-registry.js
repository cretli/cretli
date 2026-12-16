/**
 * Live MCP execution snapshots. Tokens bind to a session; Plan/Agent mode is
 * read from the current room, never from the tool-call request.
 */

import { randomUUID } from 'crypto';
import { normalizeAgentTransport } from '../agent-transport.js';
import { MCP_CRETILI_BRIDGE_PREFIX, decodeMcpToolName, encodeMcpToolName } from './mcp-tool-names.js';

/**
 * @typedef {{
 *   sessionId: string,
 *   chatId: string,
 *   workspaceId: string,
 *   executionFolder: string,
 *   moduleId: string,
 *   workspaceFile: string,
 *   workspaceFolder: string,
 *   harness: string,
 *   incarnation: string,
 *   attemptId?: string,
 *   runId?: string,
 *   delegationId?: string,
 *   browserOwnerSessionId?: string,
 *   getMode: () => string,
 * }} McpExecutionSnapshot
 */

/**
 * The snapshot below is MUTABLE: every rebind of a reused chat overwrites its
 * attempt/run/delegation ids while the incarnation (and so an older token)
 * stays valid. It therefore cannot prove which round a tool call came from.
 * Per-call provenance (`callProvenance` = { attemptId, delegationId }) must
 * come from immutable claims in the bridge token (minted in
 * mcp-integration-token.js, surfaced by resolveAuthorizedMcpContext) and is passed to
 * delegation_reply separately; never derive it from this registry.
 *
 * @type {Map<string, McpExecutionSnapshot>}
 */
const snapshots = new Map();

/**
 * @param {{ sessionId?: unknown, chatId?: unknown }} parts
 * @returns {string}
 */
export function mcpExecutionKey(parts) {
  const sessionId = String(parts?.sessionId || '').trim();
  const chatId = String(parts?.chatId || '').trim();
  if (sessionId) return `session:${sessionId}`;
  if (chatId) return `chat:${chatId}`;
  return '';
}

/**
 * @param {unknown} raw
 * @returns {'plan' | 'agent' | 'ask' | ''}
 */
export function normalizeMcpExecutionMode(raw) {
  const mode = String(raw || '').trim().toLowerCase();
  if (mode === 'plan' || mode === 'agent' || mode === 'ask') return mode;
  return '';
}

/**
 * @param {Record<string, any>} context
 * @param {{ getMode?: () => unknown, renew?: boolean }} [options]
 * @returns {McpExecutionSnapshot | null}
 */
export function rememberMcpExecutionContext(context, options = {}) {
  const sessionId = String(context?.sessionId || '').trim();
  const chatId = String(context?.chatId || '').trim();
  const key = mcpExecutionKey({ sessionId, chatId });
  if (!key) return null;
  const previous = lookupMcpExecutionContext({ sessionId, chatId });
  const hasIdentity = !!context && typeof context === 'object'
    && 'attemptId' in context && 'runId' in context && 'delegationId' in context;
  const incarnation = previous && options.renew !== true
    ? previous.incarnation
    : randomUUID();
  const getMode = typeof options.getMode === 'function'
    ? options.getMode
    : (typeof context?.getMode === 'function' ? context.getMode : () => context?.mode);
  /** @type {McpExecutionSnapshot} */
  const snapshot = {
    sessionId,
    chatId,
    workspaceId: String(context?.workspaceId || '').trim(),
    executionFolder: String(context?.executionFolder || '').trim(),
    moduleId: String(context?.moduleId || '').trim(),
    workspaceFile: String(context?.workspaceFile || '').trim(),
    workspaceFolder: String(context?.workspaceFolder || '').trim(),
    harness: normalizeAgentTransport(context?.harness || ''),
    incarnation,
    getMode: () => normalizeMcpExecutionMode(getMode()),
    // A full runtime context states the CURRENT delegation identity, empty
    // included: carrying the previous values over would pin a reused reviewer
    // chat to its earlier attempt/run. Only partial contexts inherit.
    attemptId: String(hasIdentity ? (context.attemptId || '') : (previous?.attemptId || '')).trim(),
    runId: String(hasIdentity ? (context.runId || '') : (previous?.runId || '')).trim(),
    delegationId: String(hasIdentity ? (context.delegationId || '') : (previous?.delegationId || '')).trim(),
  };
  // Browser ownership is a capability of this run, not of its current UI
  // sockets. Refreshing bridge configuration must preserve it; a new run,
  // workspace, delegation attempt or token incarnation must select afresh.
  if (previous && previous.runId && snapshot.runId === previous.runId
    && snapshot.incarnation === previous.incarnation
    && snapshot.chatId === previous.chatId && snapshot.harness === previous.harness && snapshot.workspaceId === previous.workspaceId
    && snapshot.executionFolder === previous.executionFolder && snapshot.moduleId === previous.moduleId
    && snapshot.workspaceFolder === previous.workspaceFolder && snapshot.workspaceFile === previous.workspaceFile
    && snapshot.attemptId === previous.attemptId && snapshot.delegationId === previous.delegationId
    && previous.browserOwnerSessionId) {
    snapshot.browserOwnerSessionId = previous.browserOwnerSessionId;
  }
  snapshots.set(key, snapshot);
  if (sessionId && chatId) {
    snapshots.set(mcpExecutionKey({ chatId }), snapshot);
    snapshots.set(mcpExecutionKey({ sessionId }), snapshot);
  }
  return snapshot;
}

/**
 * @param {{ sessionId?: unknown, chatId?: unknown }} parts
 */
export function revokeMcpExecutionContext(parts) {
  const sessionId = String(parts?.sessionId || '').trim();
  const chatId = String(parts?.chatId || '').trim();
  if (sessionId) snapshots.delete(mcpExecutionKey({ sessionId }));
  if (chatId) snapshots.delete(mcpExecutionKey({ chatId }));
  if (chatId) dropMcpUiCaptures(chatId);
}

/**
 * @param {{ sessionId?: unknown, chatId?: unknown }} parts
 * @returns {McpExecutionSnapshot | null}
 */
export function lookupMcpExecutionContext(parts) {
  const sessionId = String(parts?.sessionId || '').trim();
  const chatId = String(parts?.chatId || '').trim();
  if (sessionId) {
    const bySession = snapshots.get(mcpExecutionKey({ sessionId }));
    if (bySession) return bySession;
  }
  if (chatId) {
    const byChat = snapshots.get(mcpExecutionKey({ chatId }));
    if (byChat) return byChat;
  }
  return null;
}

export function resetMcpExecutionRegistryForTests() {
  snapshots.clear();
  uiCaptures.clear();
}

// --- MCP Apps View captures of bridge harnesses --------------------------------------------
//
// A bridge harness (Claude, Codex, Cursor SDK) calls an external MCP tool through
// `POST /api/mcp/bridge/call`; the harness then reports the call through its own event stream, which
// never carries the resolved View (`callTool().ui`). The route records that `ui` here, and the
// harness normalizer claims it when the matching completed tool event arrives.
//
// Matching key: (chat id, `mcp__<runtime>__<tool>`, canonical JSON of the arguments), FIFO inside one
// key. The bridge sees no harness call id, so two parallel calls with identical arguments cannot be
// told apart; they resolve to the same tool and arguments and are served in call order.
// Isolation and bounds: entries are per chat, claimed at most once, expire after
// `MCP_UI_CAPTURE_TTL_MS`, and at most `MCP_UI_CAPTURE_MAX_PER_CHAT` / `MCP_UI_CAPTURE_MAX_TOTAL` are
// kept (oldest evicted first). Only the server-side `callTool` decision is stored, never harness data.

export const MCP_UI_CAPTURE_TTL_MS = 10 * 60 * 1000;
export const MCP_UI_CAPTURE_MAX_PER_CHAT = 32;
export const MCP_UI_CAPTURE_MAX_TOTAL = 256;

/** @typedef {{ chatId: string, toolKey: string, argsKey: string, ui: Record<string, any>, at: number }} McpUiCapture */

/** @type {Map<string, McpUiCapture[]>} chat id -> captures, oldest first */
const uiCaptures = new Map();

/** @param {unknown} value */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const row = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(row).sort().filter((key) => row[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/** @param {unknown} args */
function argsKeyOf(args) {
  try {
    return canonicalJson(args && typeof args === 'object' ? args : {});
  } catch {
    return '';
  }
}

/**
 * `mcp__<runtime>__<tool>` of a harness-reported tool name, or '' when it is not a bridge tool name.
 * Accepts the bare encoded name, the harness-wrapped one (`mcp__cretli_bridge__mcp__<runtime>__<tool>`)
 * and a vendor prefix before either.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function bridgeUiToolKey(name) {
  let text = String(name || '').trim();
  if (!text) return '';
  // Strict prefix forms only: `mcp__cretli_bridge__mcp__<runtime>__<tool>` or `mcp__<runtime>__<tool>`.
  // A substring match would let `xcretli_bridgex__mcp__...` pass as a bridge call.
  if (text.startsWith(MCP_CRETILI_BRIDGE_PREFIX)) text = text.slice(MCP_CRETILI_BRIDGE_PREFIX.length);
  else if (!text.startsWith('mcp__')) return '';
  const decoded = decodeMcpToolName(text);
  return decoded ? `mcp__${decoded.runtimeName}__${decoded.toolName}` : '';
}

/** @param {string} chatId */
function dropMcpUiCaptures(chatId) {
  uiCaptures.delete(chatId);
}

/**
 * @param {number} now
 * @returns {void}
 */
function pruneUiCaptures(now) {
  let total = 0;
  for (const [chatId, rows] of uiCaptures) {
    const live = rows.filter((row) => now - row.at < MCP_UI_CAPTURE_TTL_MS);
    if (live.length === 0) uiCaptures.delete(chatId);
    else if (live.length !== rows.length) uiCaptures.set(chatId, live);
    total += live.length;
  }
  while (total > MCP_UI_CAPTURE_MAX_TOTAL) {
    let oldestChat = '';
    let oldestAt = Infinity;
    for (const [chatId, rows] of uiCaptures) if (rows[0] && rows[0].at < oldestAt) { oldestAt = rows[0].at; oldestChat = chatId; }
    if (!oldestChat) break;
    const rows = /** @type {McpUiCapture[]} */ (uiCaptures.get(oldestChat));
    rows.shift();
    if (rows.length === 0) uiCaptures.delete(oldestChat);
    total -= 1;
  }
}

/**
 * Remember the View a bridge tool call resolved. A call without a usable `ui` records nothing.
 *
 * @param {{ chatId?: unknown, serverId?: unknown, toolName?: unknown, args?: unknown, ui?: unknown, now?: number }} input
 * @returns {boolean} whether an entry was stored
 */
export function recordMcpUiCapture(input) {
  const chatId = String(input?.chatId || '').trim();
  const serverId = String(input?.serverId || '').trim();
  const toolName = String(input?.toolName || '').trim();
  const ui = input?.ui;
  if (!chatId || !serverId || !toolName || !ui || typeof ui !== 'object' || Array.isArray(ui)) return false;
  if (typeof (/** @type {any} */ (ui)).uri !== 'string' || !(/** @type {any} */ (ui)).uri.startsWith('ui://')) return false;
  const now = input.now ?? Date.now();
  pruneUiCaptures(now);
  const rows = uiCaptures.get(chatId) || [];
  rows.push({ chatId, toolKey: encodeMcpToolName(serverId, toolName), argsKey: argsKeyOf(input.args), ui: { ...(/** @type {Record<string, any>} */ (ui)), serverId }, at: now });
  while (rows.length > MCP_UI_CAPTURE_MAX_PER_CHAT) rows.shift();
  uiCaptures.set(chatId, rows);
  pruneUiCaptures(now);
  return true;
}

/**
 * Claim (and remove) the View of one completed harness tool event: same tool and same canonical
 * arguments, oldest first. There is no looser fallback: a call whose arguments match no capture gets
 * no View (fail closed) and the pending capture stays for its own call until it expires.
 *
 * @param {{ chatId?: unknown, name?: unknown, args?: unknown, now?: number }} input
 * @returns {Record<string, any> | null}
 */
export function claimMcpUiCapture(input) {
  const chatId = String(input?.chatId || '').trim();
  const toolKey = bridgeUiToolKey(input?.name);
  if (!chatId || !toolKey) return null;
  pruneUiCaptures(input.now ?? Date.now());
  const rows = uiCaptures.get(chatId);
  if (!rows) return null;
  const argsKey = argsKeyOf(input.args);
  const hit = rows.find((row) => row.toolKey === toolKey && row.argsKey === argsKey);
  if (!hit) return null;
  rows.splice(rows.indexOf(hit), 1);
  if (rows.length === 0) uiCaptures.delete(chatId);
  return hit.ui;
}

/** @param {unknown} chatId */
export function countMcpUiCaptures(chatId) {
  if (chatId === undefined) return [...uiCaptures.values()].reduce((sum, rows) => sum + rows.length, 0);
  return (uiCaptures.get(String(chatId || '').trim()) || []).length;
}
