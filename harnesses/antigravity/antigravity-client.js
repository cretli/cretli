import { isMutatingPlanModeShellCommand, readPlanModeShellCommand } from '../../lib/sdk/sdk-plan-guard.ts';
import { isReviewReadOnlyAssignment } from '../../lib/delegation-review-policy.js';
import { configureAntigravitySession } from './antigravity-session-config.js';
import { buildSdkPromptMessage } from '../../lib/sdk/sdk-prompt-images.ts';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolveAntigravityCli } from './antigravity-config.js';
import { buildAssistantDeltaEvent, buildToolCallEvent } from '../../lib/agent-harness/event-normalizer.ts';
import { ANTIGRAVITY_MCP_TOOL_BUDGET_BYTES } from '../../lib/mcp/mcp-budget-tools.js';
import { isReadOnlyBuiltinMcpToolName, isReviewProtocolMcpToolName } from '../../lib/mcp/mcp-policy.js';
import { MCP_CRETILI_BRIDGE_RUNTIME, MCP_PLAN_MODE_OPEN_TOOLS, resolveCretliBuiltinToolName } from '../../lib/mcp/mcp-tool-names.js';
import { readAntigravityCommandNames } from './antigravity-context.js';

/** ACP v1 uses one JSON-RPC object per line on stdio. */
export class AntigravityConnection {
  constructor({ cwd, bin = resolveAntigravityCli(), spawnProcess = spawn, onUpdate = (_params) => {}, onPermission = async (_params) => ({ outcome: { outcome: 'cancelled' } }) }) {
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.child = spawnProcess(bin, ['acp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    this.onUpdate = onUpdate;
    this.onPermission = onPermission;
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', (line) => {
      if (Buffer.byteLength(line) > 8 * 1024 * 1024) return this.close(new Error('Antigravity ACP message exceeds size limit'));
      try { void this.receive(JSON.parse(line)).catch((error) => this.close(error)); }
      catch { this.close(new Error('Invalid JSON from Antigravity ACP')); }
    });
    // Drain diagnostics separately; they are not protocol events or chat content.
    this.child.stderr.on('data', () => {});
    this.child.stdin.on('error', (error) => this.close(error));
    this.child.on('error', (error) => this.close(error));
    this.child.on('exit', (code, signal) => this.close(new Error(`Antigravity CLI exited (${signal || code})`)));
  }

  write(message) {
    if (this.closed) throw new Error('Antigravity connection is closed');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  request(method, params, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('Antigravity connection is closed'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => this.close(new Error(`Antigravity ${method} timed out`)), timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); } catch (error) { this.close(error); }
    });
  }

  async receive(message) {
    if (message.method === 'session/update') {
      this.onUpdate(message.params);
    } else if (message.method && message.id !== undefined) {
      if (message.method !== 'session/request_permission') {
        this.write({ id: message.id, error: { code: -32601, message: 'Client capability not supported' } });
        return;
      }
      let result;
      try { result = await this.onPermission(message.params); }
      catch { result = { outcome: { outcome: 'cancelled' } }; }
      if (!this.closed) this.write({ id: message.id, result });
    } else if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`Antigravity ACP: ${message.error.message || 'request failed'}`));
      else pending.resolve(message.result);
    }
  }

  close(error = new Error('Antigravity connection closed')) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.lines.close();
    this.child.stdin.destroy();
    const kill = (signal) => {
      if (process.platform !== 'win32' && this.child.pid) {
        try { process.kill(-this.child.pid, signal); } catch { this.child.kill(signal); }
      } else this.child.kill(signal);
    };
    kill('SIGTERM');
    const timer = setTimeout(() => kill('SIGKILL'), 1500);
    timer.unref();
    this.child.once('close', () => clearTimeout(timer));
  }
}

/** Merge partial ACP tool updates by id; text chunks are deltas. */
export function createAntigravityEventNormalizer(onEvent) {
  const tools = new Map();
  let thoughts = '';
  return (update) => {
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      onEvent(buildAssistantDeltaEvent(update.content.text));
    } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
      thoughts += update.content.text;
      onEvent({ type: 'thinking', text: thoughts, streamTextMode: 'snapshot' });
    } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      const patch = Object.fromEntries(Object.entries(update).filter(([, value]) => value != null));
      const tool = { ...tools.get(update.toolCallId), ...patch };
      tools.set(update.toolCallId, tool);
      onEvent(buildToolCallEvent({
        callId: tool.toolCallId, name: tool.name || tool.title || tool.kind || 'tool',
        status: tool.status === 'completed' ? 'completed' : tool.status === 'failed' ? 'error' : 'running',
        args: tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {},
        result: tool.rawOutput ?? tool.content,
      }));
    }
  };
}

/**
 * Antigravity reports an exhausted account quota as the final assistant
 * text ("⚠ Individual quota reached. … Resets in 166h45m41s.") and still ends
 * the turn with `end_turn`. Returns that notice, or '' for a normal answer.
 *
 * @param {unknown} text assistant text since the last tool call
 * @returns {string}
 */
export function readAntigravityQuotaNotice(text) {
  const notice = String(text || '').replace(/^(?:\s|⚠|️)+/u, '').trim();
  return notice.length <= 500 && (
    /\bquota\s+reached\b/i.test(notice)
    || /^(?:\d+-hour\s+)?third-party usage limit reached\b/i.test(notice)
  ) ? notice : '';
}

/** @param {unknown} value @returns {number|null} */
function readTokenCount(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
}

/**
 * Turn the ACP usage signals of one prompt into the shared harness events.
 *
 * `usage_update { used, size }` is the session's current context occupancy
 * and window; the `session/prompt` result carries the turn's token split.
 * Antigravity reports `inputTokens` without cached tokens (disjoint) and
 * counts thought tokens inside `outputTokens`, so the prompt size is
 * input + cache read + cache write.
 *
 * @param {{ result?: any, usageUpdate?: { used?: unknown, size?: unknown } | null, model?: string, observedAt?: string, turnId?: string }} input
 * @returns {Array<Record<string, any>>} `context_usage` (meter/cache samples) and `usage` (ledger) events
 */
export function buildAntigravityUsageEvents({ result, usageUpdate = null, model = '', observedAt = new Date().toISOString(), turnId = '' }) {
  const raw = result?.usage && typeof result.usage === 'object' ? result.usage : null;
  if (!raw) return [];
  const input = readTokenCount(raw.inputTokens);
  const output = readTokenCount(raw.outputTokens);
  if (input == null && output == null) return [];
  const cacheRead = readTokenCount(raw.cachedReadTokens) ?? 0;
  const cacheWrite = readTokenCount(raw.cachedWriteTokens) ?? 0;
  const reasoning = readTokenCount(raw.thoughtTokens);
  const promptTokens = (input ?? 0) + cacheRead + cacheWrite;
  const used = readTokenCount(usageUpdate?.used);
  const window = readTokenCount(usageUpdate?.size);
  const total = used != null && used > 0 ? used : readTokenCount(raw.totalTokens) ?? promptTokens + (output ?? 0);
  // `session/prompt` sums tokens across every LLM call in the turn, whereas
  // `usage_update.used` is the final call's context occupancy. When a turn made
  // multiple calls (`promptTokens > used`), never attach turn-summed input/cache
  // counters to the single-call occupancy reading.
  const multiCallTurn = used != null && used > 0 && promptTokens > used;
  const ledgerUsage = {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    ...(reasoning != null && output != null && reasoning <= output ? { reasoningTokens: reasoning } : {}),
  };
  const events = [];
  if (promptTokens > 0 && total > 0) {
    events.push({
      type: 'context_usage',
      source: 'antigravity-acp',
      model,
      usage: multiCallTurn
        ? {
            inputTokens: total,
            outputTokens: null,
            totalTokens: total,
            cacheReadTokens: null,
            cacheWriteTokens: null,
          }
        : {
            inputTokens: promptTokens,
            outputTokens: output,
            totalTokens: total,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            ...(ledgerUsage.reasoningTokens != null ? { reasoningTokens: ledgerUsage.reasoningTokens } : {}),
          },
      contextWindowTokens: window != null && window > 0 ? window : null,
      observedAt,
      ...(turnId ? { turnId } : {}),
    });
  }
  events.push({ type: 'usage', model, usage: ledgerUsage, final: true, ...(turnId ? { turnId } : {}) });
  return events;
}

/**
 * Antigravity names an MCP tool `mcp_<server>_<tool>` (for the Cretli bridge:
 * `mcp_cretli_bridge_mcp__cretli_builtincretl__todo_show`). Returns the shared
 * `mcp__<server>__<tool>` form for a configured server, or '' when the name is
 * not an MCP tool of one of them. The longest server name wins on overlap.
 *
 * @param {unknown} name
 * @param {string[]} serverNames
 * @returns {string}
 */
export function readAntigravityMcpToolName(name, serverNames) {
  const value = String(name || '');
  const server = [...serverNames].sort((a, b) => b.length - a.length)
    .find((candidate) => candidate && value.startsWith(`mcp_${candidate}_`) && value.length > candidate.length + 5);
  return server ? `mcp__${server}__${value.slice(server.length + 5)}` : '';
}

/**
 * Plan/Ask/review may call a Cretli bridge tool only when it is a builtin read
 * tool, the review protocol reply, or a plan-open tool. Every other MCP tool
 * (writes, the `cretli_mcp_call` wrapper, foreign servers) stays denied.
 *
 * @param {string} mcpName `mcp__<server>__<tool>`
 * @returns {boolean}
 */
export function isAntigravityReadOnlyMcpTool(mcpName) {
  if (!mcpName.startsWith(`mcp__${MCP_CRETILI_BRIDGE_RUNTIME}__`)) return false;
  if (isReadOnlyBuiltinMcpToolName(mcpName) || isReviewProtocolMcpToolName(mcpName)) return true;
  const builtin = resolveCretliBuiltinToolName(mcpName);
  return builtin !== null && MCP_PLAN_MODE_OPEN_TOOLS.includes(builtin);
}

export function acpMcpServers(servers) {
  return Object.entries(servers || {}).map(([name, server]) => {
    if (!server.command) throw new Error('Antigravity MCP requires the managed stdio bridge');
    const env = { ...(server.env || {}) };
    // Antigravity CLI caps eager MCP tool schemas at ~60 KB smallest-first and
    // drops larger tools (todo_*, delegation_start, model_pick, browser_open).
    // Budget the bridge catalog so core tools stay directly callable and any
    // overflow remains accessible via cretli_mcp_search / cretli_mcp_call.
    if (name === 'cretli_bridge' && env.CRETLI_MCP_TOOL_BUDGET_BYTES === undefined && process.env.CRETLI_MCP_TOOL_BUDGET_BYTES !== '0') {
      env.CRETLI_MCP_TOOL_BUDGET_BYTES = String(process.env.CRETLI_MCP_TOOL_BUDGET_BYTES || ANTIGRAVITY_MCP_TOOL_BUDGET_BYTES);
    }
    return { name, command: server.command, args: server.args || [], env: Object.entries(env).map(([key, value]) => ({ name: key, value: String(value) })) };
  });
}

/**
 * A fresh ACP process per turn gives bounded lifetime and reloads MCP policy.
 *
 * Steering: ACP v1 has no steer method, but the Antigravity CLI accepts another
 * `session/prompt` on a session whose prompt is still running. It answers the
 * earlier request at once with `end_turn` (no usage) and continues one merged
 * turn that sees both messages; the last request carries the turn's result.
 * `onSteerReady` receives a `steer(text)` function while such an injection is
 * possible and `null` once the turn is finishing; `steer` returns false when
 * the text was not written, so the caller can queue it as a follow-up.
 */
export async function runAntigravityPrompt({ cwd, model, sessionId, prompt, mode, assignment, scoutReadOnly, mcpServers, signal, checkPermission, onSession, onEvent, onConfiguration = (_config) => {}, onUsageUpdate = (_update) => {}, promptImageOptions = {}, turnId = '', onCommands = (_names) => {}, onSessionDropped = async () => {}, onSteerReady = (_steer) => {}, connectionFactory = (options) => new AntigravityConnection(options) }) {
  if (signal?.aborted) throw new Error('Antigravity run cancelled');
  // Scout requires certified enforcement; review has a separate uncertified opt-in.
  if (scoutReadOnly) throw new Error('Antigravity is not certified for read-only scout runs');
  const review = isReviewReadOnlyAssignment(assignment);
  if (review) mode = 'plan';
  let replaying = true;
  let activeSession = '';
  /** @type {{ used?: unknown, size?: unknown } | null} */
  let usageUpdate = null;
  let replayed = 0;
  let assistantText = '';
  let usedTools = false;
  let steerClosed = false;
  const normalize = createAntigravityEventNormalizer(onEvent);
  const mcpServerNames = Object.keys(mcpServers || {});
  const connection = connectionFactory({
    cwd,
    onUpdate: (params) => {
      const kind = params.update?.sessionUpdate;
      if (kind === 'available_commands_update') {
        const names = readAntigravityCommandNames(params.update);
        if (names.length) onCommands(names);
        return;
      }
      if (replaying) {
        // Keep the initial usage_update (advertises the model context window on session/new and session/load).
        if (kind === 'usage_update') {
          usageUpdate = params.update;
          onUsageUpdate(params.update);
        }
        // History replay of the resumed session proves it still exists.
        if (sessionId && params.sessionId === sessionId && !['usage_update', 'session_info_update'].includes(kind)) replayed += 1;
        return;
      }
      if (params.sessionId !== activeSession) return;
      if (kind === 'usage_update') {
        usageUpdate = params.update;
        onUsageUpdate(params.update);
      } else {
        if (kind === 'agent_message_chunk' && params.update.content?.type === 'text') assistantText += params.update.content.text;
        else if (kind === 'tool_call') {
          usedTools = true;
          assistantText = '';
        }
        normalize(params.update);
      }
    },
    onPermission: async (params) => {
      if (replaying || params.sessionId !== activeSession || signal?.aborted) return { outcome: { outcome: 'cancelled' } };
      // Never grant a lasting permission on behalf of a single Cretli approval.
      const option = params.options?.find((item) => item.kind === 'allow_once');
      if (!option) return { outcome: { outcome: 'cancelled' } };
      const tool = params.toolCall || {};
      const name = ({ execute: 'run_terminal_command', edit: 'edit_file', delete: 'delete_file', read: 'read_file', search: 'grep', fetch: 'web_fetch' })[tool.kind] || tool.name || 'antigravity_tool';
      let input = tool.rawInput || {};
      const mcpName = readAntigravityMcpToolName(tool.name, mcpServerNames);
      if (mode === 'plan' || mode === 'ask') {
        // Any denied permission ends the whole Antigravity turn and fails every
        // parallel tool call with it, so read-only Cretli MCP tools must pass.
        if (mcpName) {
          if (!isAntigravityReadOnlyMcpTool(mcpName)) return { outcome: { outcome: 'cancelled' } };
        } else if (review && tool.kind === 'execute') {
          // ACP uses CommandLine; the shared host permission gate expects command.
          const command = readPlanModeShellCommand(input.CommandLine ?? input.command ?? input.commandLine ?? input.cmd);
          if (!command || isMutatingPlanModeShellCommand(command)) return { outcome: { outcome: 'cancelled' } };
          input = { ...input, command };
        } else if (!['read', 'search', 'think'].includes(tool.kind)) {
          return { outcome: { outcome: 'cancelled' } };
        }
      }
      const decision = await checkPermission(name, input);
      return { outcome: decision.outcome === 'proceed' ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
    },
  });
  let cancelTimer;
  const abort = () => {
    const error = new Error('Antigravity run cancelled');
    if (!replaying && activeSession && typeof connection.write === 'function') {
      try {
        connection.write({ method: 'session/cancel', params: { sessionId: activeSession } });
        cancelTimer = setTimeout(() => connection.close(error), 1500);
        cancelTimer.unref();
        return;
      } catch { /* A broken pipe still needs immediate process cleanup. */ }
    }
    connection.close(error);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) abort();
    const init = await connection.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'cretli', version: '0.5.0' } });
    if (init.protocolVersion !== 1) throw new Error('Antigravity returned an unsupported ACP version');
    if (sessionId && !init.agentCapabilities?.loadSession) throw new Error('This Antigravity CLI cannot resume saved sessions; start a new chat');
    const params = { cwd, mcpServers: acpMcpServers(mcpServers), ...(sessionId ? { sessionId } : {}) };
    const session = await connection.request(sessionId ? 'session/load' : 'session/new', params);
    activeSession = sessionId || session.sessionId;
    if (!activeSession) throw new Error('Antigravity did not return a session id');
    // Loading an unknown id silently yields an empty session; the model lost the history.
    if (sessionId && replayed === 0) await onSessionDropped();
    await onSession(activeSession);
    const configuration = await configureAntigravitySession(connection, activeSession, session, { model, mode });
    onConfiguration(configuration);
    const message = await buildSdkPromptMessage(prompt, promptImageOptions);
    /** @type {Array<{ type: string, text?: string, data?: string, mimeType?: string }>} */
    const promptBlocks = [{ type: 'text', text: typeof message === 'string' ? message : message.text }];
    if (typeof message !== 'string') {
      if (!init.agentCapabilities?.promptCapabilities?.image) throw new Error('This Antigravity CLI does not support image attachments');
      for (const image of message.images) promptBlocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
    }
    if (signal?.aborted) throw new Error('Antigravity run cancelled');
    replaying = false;
    const usageModel = String(model && model !== 'default' ? model : configuration?.modelId || '');
    let current = connection.request('session/prompt', { sessionId: activeSession, prompt: promptBlocks }, 0);
    // Superseded requests are awaited by the loop below or not at all.
    current.catch(() => {});
    const connectionClosed = () => connection.closed === true;
    onSteerReady((text) => {
      const trimmed = String(text || '').trim();
      if (steerClosed || !trimmed || signal?.aborted || connectionClosed()) return false;
      const next = connection.request('session/prompt', { sessionId: activeSession, prompt: [{ type: 'text', text: trimmed }] }, 0);
      next.catch(() => {});
      // `request` closes the connection when the write itself fails.
      if (connectionClosed()) return false;
      current = next;
      return true;
    });
    let result;
    for (;;) {
      const pending = current;
      let value;
      try {
        value = await pending;
      } catch (error) {
        if (pending === current) throw error;
        continue;
      }
      if (pending === current) {
        // Decided synchronously with the check: a later steer is refused, not lost.
        steerClosed = true;
        result = value;
        break;
      }
      // A request that finished on its own before the steer landed still spent tokens.
      for (const event of buildAntigravityUsageEvents({ result: value, usageUpdate, model: usageModel, turnId })) onEvent(event);
    }
    if (signal?.aborted || result.stopReason === 'cancelled') throw new Error('Antigravity run cancelled');
    // Usage is reported before an error stop too: those tokens were still spent.
    for (const event of buildAntigravityUsageEvents({ result, usageUpdate, model: usageModel, turnId })) onEvent(event);
    if (result.stopReason !== 'end_turn') throw new Error(`Antigravity stopped: ${result.stopReason || 'unknown reason'}`);
    // A quota notice is a provider refusal, not an answer: fail the run so the
    // shared usage-limit store locks the harness until the stated reset.
    const quota = readAntigravityQuotaNotice(assistantText);
    // After tool use, an explanation can quote quota errors. Require the provider's standalone notice.
    const providerNotice = /^Individual quota reached\.\s+(?:Please upgrade your subscription to increase your limits\.\s+)?Resets in (?:\d+[hms]\s*)+\.?$/i;
    if (quota && (!usedTools || providerNotice.test(quota))) throw new Error(`Antigravity usage limit: ${quota}`);
    return result;
  } finally {
    steerClosed = true;
    onSteerReady(null);
    clearTimeout(cancelTimer);
    signal?.removeEventListener('abort', abort);
    connection.close();
  }
}
