/**
 * Claude adapter for the common native-subagent model (`lib/native-subagents`).
 *
 * Two independent sources feed the same projection:
 *  - live: raw SDK messages captured BEFORE the parent active-turn gate
 *    (`createClaudeSubagentCapture`), normalized per subagent;
 *  - history: `listSubagents` / `getSubagentMessages` of the Claude SDK
 *    (`readClaudeSubagentHistory`), read from the config home that owns the
 *    parent's session and never from a client-supplied path.
 *
 * Nothing here starts a query, touches the usage ledger or feeds child text to
 * the parent answer: the parent normalizer already drops `parent_tool_use_id`
 * text, and the parent's `result.usage` already contains its children.
 */
import { fork } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClaudeProcessEnv } from './claude-api-key.ts';
import { claudeProfileRefOf } from './claude-profile.ts';
import { defineNativeSubagentAdapter } from '../native-subagents/contract.js';

const HARNESS = 'claude';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:\-/]{0,199}$/;
const AGENT_TOOL_NAMES = new Set(['Agent', 'Task']);
const TERMINAL_TASK_STATUS: Record<string, string> = { completed: 'completed', failed: 'failed', stopped: 'stopped', killed: 'stopped' };
export const CLAUDE_HISTORY_PAGE = 100;
export const CLAUDE_HISTORY_MAX_AGENTS = 64;
export const CLAUDE_HISTORY_MAX_PAGES = 20;

type Rec = Record<string, any>;
export type NativeEvent = Rec;

const asRec = (value: unknown): Rec | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : null);
const validId = (value: unknown): value is string => typeof value === 'string' && ID_RE.test(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

interface AgentState {
  taskId: string;
  sessionId: string;
  runId: string;
  runSeq: number;
  toolUseId: string;
  discovered: boolean;
}

/** True for a subagent (local_agent) task; shell/monitor/workflow tasks are not subagents. */
function isAgentTask(rec: Rec): boolean {
  const type = str(rec.task_type);
  if (type) return type === 'local_agent';
  return Boolean(str(rec.subagent_type));
}

/** Maps one SDK/session message into message and tool events under a fixed identity head. */
export function mapContentBlocks(head: Rec, rec: Rec, role: 'assistant' | 'user'): NativeEvent[] {
  const message = asRec(rec.message);
  const messageId = validId(rec.uuid) ? rec.uuid : (validId(message?.id) ? message!.id : '');
  if (!message || !messageId) return [];
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (Array.isArray(message.content) ? message.content : []);
  head = { ...head, nativeIdentityScope: 'agent' };
  const out: NativeEvent[] = [];
  content.forEach((raw: unknown, index: number) => {
    const block = asRec(raw);
    if (!block) return;
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      out.push({ ...head, type: 'message', role, nativeMessageId: messageId, blockIndex: index, text: block.text, final: true });
    } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
      out.push({ ...head, type: 'message', role: 'thinking', nativeMessageId: messageId, blockIndex: index, text: block.thinking, final: true });
    } else if (block.type === 'tool_use' && validId(block.id)) {
      out.push({ ...head, type: 'tool_call', nativeToolId: block.id, name: str(block.name) || 'tool', input: block.input ?? {} });
    } else if (block.type === 'tool_result' && validId(block.tool_use_id)) {
      out.push({ ...head, type: 'tool_result', nativeToolId: block.tool_use_id, output: block.content ?? '', isError: block.is_error === true });
    }
  });
  return out;
}

/**
 * Stateful, I/O-free normalizer. `observe()` maps one raw SDK message to
 * common-model events; the caller persists them. One instance per parent chat.
 */
export function createClaudeSubagentCapture(existing: Rec[] = []) {
  const agents = new Map<string, AgentState>();
  /** tool_use_id (Agent/Task call or task_started.tool_use_id) -> task id. Alias only. */
  const aliasToTask = new Map<string, string>();
  const aliasToRun = new Map<string, Rec>();
  /** Main-thread Agent/Task calls seen, used only for the legacy fallback identity. */
  const pendingCalls = new Map<string, Rec>();

  function agentFor(taskId: string, sessionId: string): AgentState {
    const key = `${sessionId}\u0000${taskId}`;
    let agent = agents.get(key);
    if (!agent) {
      agent = { taskId, sessionId, runId: '', runSeq: -1, toolUseId: '', discovered: false };
      agents.set(key, agent);
    }
    return agent;
  }

  for (const row of existing) {
    if (row.harness !== HARNESS) continue;
    const agent = agentFor(row.nativeAgentId, row.nativeSessionId);
    agent.runId = String(row.currentInvocationId || '').startsWith('history-') ? '' : row.currentInvocationId || '';
    agent.runSeq = row.currentInvocationSeq ?? 0;
    agent.discovered = true;
    for (const [alias, invocationId] of Object.entries(row.invocationAliases || {})) {
      aliasToTask.set(`${agent.sessionId}:${alias}`, agent.taskId);
      aliasToRun.set(`${agent.sessionId}:${alias}`, { invocationId });
    }
  }

  /** Returns false when the run is older than the one already shown (a late frame). */
  function adoptRun(agent: AgentState, runId: string): boolean {
    if (!runId) return true;
    if (runId === agent.runId) return true;
    // SDK 0.3.328 SDKTaskStartedMessage explicitly guarantees plain-string run ordering.
    if (agent.runId && runId < agent.runId) return false;
    agent.runId = runId;
    agent.runSeq += 1;
    return true;
  }

  const base = (agent: AgentState) => ({
    harness: HARNESS,
    nativeSessionId: agent.sessionId,
    nativeAgentId: agent.taskId,
    invocationId: agent.runId || agent.toolUseId || 'run-0',
    invocationSeq: Math.max(0, agent.runSeq),
  });

  function discoverEvent(agent: AgentState, rec: Rec): NativeEvent {
    agent.discovered = true;
    return {
      ...base(agent),
      type: 'discovered',
      task: str(rec.prompt) || str(rec.description),
      title: str(rec.description),
      agentType: str(rec.subagent_type),
      parentNativeAgentId: validId(rec.parent_task_id) ? rec.parent_task_id : '',
      toolCallAlias: validId(rec.tool_use_id) ? rec.tool_use_id : '',
    };
  }

  function statusEvent(agent: AgentState, status: string, evidence: string): NativeEvent {
    return { ...base(agent), type: 'status', status, evidence };
  }

  function onSystem(rec: Rec): NativeEvent[] {
    const subtype = str(rec.subtype);
    const sessionId = str(rec.session_id);
    if (!validId(sessionId)) return [];
    const out: NativeEvent[] = [];
    if (subtype === 'background_tasks_changed' && Array.isArray(rec.tasks)) {
      // REPLACE-semantics snapshot of live tasks. A task missing from it is NOT
      // proof that the foreground subagent ended, so only presence is recorded.
      for (const raw of rec.tasks as Rec[]) {
        const task = asRec(raw);
        if (!task || !validId(task.task_id) || !isAgentTask(task)) continue;
        const agent = agentFor(task.task_id, sessionId);
        if (!adoptRun(agent, str(task.run_id))) continue;
        if (!agent.discovered) out.push(discoverEvent(agent, task));
        out.push(statusEvent(agent, 'running', ''));
      }
      return out;
    }
    if (!['task_started', 'task_progress', 'task_updated', 'task_notification'].includes(subtype)) return [];
    if (!validId(rec.task_id)) return [];
    if (subtype !== 'task_updated' && subtype !== 'task_notification' && !isAgentTask(rec) && !agents.has(`${sessionId}\u0000${rec.task_id}`)) return [];
    if (['task_updated', 'task_notification'].includes(subtype) && !agents.get(`${sessionId}\u0000${rec.task_id}`)?.discovered) return [];
    const agent = agentFor(rec.task_id, sessionId);
    if (subtype === 'task_started' && !isAgentTask(rec)) return [];
    if (!adoptRun(agent, str(rec.run_id))) return [];
    if (validId(rec.tool_use_id)) {
      agent.toolUseId = rec.tool_use_id;
      aliasToTask.set(`${sessionId}:${rec.tool_use_id}`, agent.taskId);
      aliasToRun.set(`${sessionId}:${rec.tool_use_id}`, { invocationId: agent.runId, invocationSeq: agent.runSeq });
    }
    if (subtype === 'task_started') {
      out.push(discoverEvent(agent, rec));
      out.push(statusEvent(agent, 'running', ''));
    } else if (subtype === 'task_progress') {
      if (!agent.discovered) out.push(discoverEvent(agent, rec));
      out.push(statusEvent(agent, 'running', ''));
    } else if (subtype === 'task_updated') {
      // A patch for a task this capture never saw start is a shell task, not a subagent.
      if (!agent.discovered) return [];
      const status = str(asRec(rec.patch)?.status);
      if (TERMINAL_TASK_STATUS[status]) out.push(statusEvent(agent, TERMINAL_TASK_STATUS[status], `task_updated:${status}`));
      else if (status === 'running') out.push(statusEvent(agent, 'running', ''));
      else if (status === 'paused') out.push(statusEvent(agent, 'waiting', ''));
    } else {
      if (!agent.discovered) return [];
      const status = TERMINAL_TASK_STATUS[str(rec.status)];
      if (status) out.push(statusEvent(agent, status, 'task_notification'));
    }
    return out;
  }

  /** Resolves the subagent a forwarded message belongs to; legacy SDKs fall back to the call id. */
  function resolveChild(rec: Rec, parentToolUseId: string): { agent: AgentState, events: NativeEvent[] } | null {
    const sessionId = str(rec.session_id);
    if (!validId(sessionId) || !validId(parentToolUseId)) return null;
    const taskId = validId(rec.agent_id) ? rec.agent_id : aliasToTask.get(`${sessionId}:${parentToolUseId}`);
    if (taskId) {
      const agent = agentFor(taskId, sessionId);
      const events = agent.discovered ? [] : [discoverEvent(agent, { tool_use_id: parentToolUseId })];
      aliasToTask.set(`${sessionId}:${parentToolUseId}`, taskId);
      return { agent, events };
    }
    // No task_started seen (older SDK/CLI): an identity of its own per call id,
    // never merged into another run.
    const agent = agentFor(`call-${parentToolUseId}`, sessionId);
    agent.toolUseId = parentToolUseId;
    const events: NativeEvent[] = [];
    if (!agent.discovered) {
      const call = pendingCalls.get(`${sessionId}:${parentToolUseId}`) || {};
      events.push(discoverEvent(agent, {
        description: str(call.description), prompt: str(call.prompt), subagent_type: str(call.subagent_type), tool_use_id: parentToolUseId,
      }));
      events.push(statusEvent(agent, 'running', ''));
    }
    return { agent, events };
  }


  function observe(message: unknown): NativeEvent[] {
    const rec = asRec(message);
    if (!rec) return [];
    const type = str(rec.type);
    if (type === 'system') return onSystem(rec);
    if (type !== 'assistant' && type !== 'user') return [];
    const parentToolUseId = str(rec.parent_tool_use_id);
    if (!parentToolUseId) {
      // Main thread: remember Agent/Task calls (legacy fallback metadata only).
      const content = asRec(rec.message)?.content;
      if (type === 'assistant' && Array.isArray(content)) {
        for (const raw of content) {
          const block = asRec(raw);
          if (block?.type === 'tool_use' && AGENT_TOOL_NAMES.has(str(block.name)) && validId(block.id)) {
            pendingCalls.set(`${str(rec.session_id)}:${block.id}`, asRec(block.input) || {});
            if (pendingCalls.size > 256) pendingCalls.delete(pendingCalls.keys().next().value as string);
          }
        }
      }
      return [];
    }
    const resolved = resolveChild(rec, parentToolUseId);
    if (!resolved) return [];
    const run = validId(rec.agent_id) ? undefined : aliasToRun.get(`${resolved.agent.sessionId}:${parentToolUseId}`);
    return [...resolved.events, ...mapContentBlocks({ ...base(resolved.agent), ...run }, rec, type as 'assistant' | 'user')];
  }

  /** Task ids (per session) known to this capture; used by the history importer. */
  const known = () => [...agents.values()].map((agent) => ({ taskId: agent.taskId, sessionId: agent.sessionId, runId: agent.runId, runSeq: agent.runSeq }));
  return { observe, known };
}

export interface ClaudeHistoryParent {
  id: string;
  claudeSessionId?: string;
  claudeSessionAuthMode?: string;
  /** Pinned credential profile: transcripts live in that profile generation's config dir only. */
  credentialProfileId?: string;
  credentialProfileGeneration?: number;
  workspaceFolder?: string;
  existing?: Rec[];
}

/** Read-only SDK calls run with a private environment, never changing the server's auth. */
export function readClaudeHistoryInProcess(request: Rec, env: Record<string, string | undefined>): Promise<Rec[]> {
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(new URL('./claude-subagent-history-worker.mjs', import.meta.url)), [], {
      env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
    });
    const result: Rec[] = [];
    let bytes = 0;
    const timer = setTimeout(() => { child.kill(); reject(Object.assign(new Error('Claude history timeout'), { code: 'claude_history_unavailable' })); }, 15000);
    child.on('message', (message: any) => {
      bytes += Buffer.byteLength(JSON.stringify(message));
      if (bytes > 32 * 1024 * 1024) { child.kill(); reject(new Error('Claude history payload limit')); return; }
      if (message.agentId) result.push(message);
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(result); else reject(Object.assign(new Error('Claude history reader failed'), { code: 'claude_history_unavailable' }));
    });
    child.send(request);
  });
}

/** SDK history has stable UUIDs but does not expose run ids. Unknown mappings stay explicit. */
export async function readClaudeSubagentHistory(parent: ClaudeHistoryParent, deps: {
  env?: Record<string, string | undefined>, read?: typeof readClaudeHistoryInProcess,
} = {}): Promise<NativeEvent[]> {
  const sessionId = str(parent.claudeSessionId);
  if (!validId(sessionId) || !parent.workspaceFolder) return [];
  const authMode = parent.claudeSessionAuthMode === 'subscription' ? 'subscription' : parent.claudeSessionAuthMode === 'api-key' ? 'api-key' : undefined;
  let env: Record<string, string | undefined>;
  try { env = deps.env || buildClaudeProcessEnv({ authMode, credentialProfile: claudeProfileRefOf(parent) }); } catch (error) {
    if (parent.credentialProfileId) return [];
    throw error;
  }
  const rows = await (deps.read || readClaudeHistoryInProcess)({
    sessionId, dir: parent.workspaceFolder, maxAgents: CLAUDE_HISTORY_MAX_AGENTS,
    maxPages: CLAUDE_HISTORY_MAX_PAGES, pageSize: CLAUDE_HISTORY_PAGE,
    knownIds: (parent.existing || []).filter((r) => r.nativeSessionId === sessionId && r.harness === HARNESS).map((r) => r.nativeAgentId),
  }, env);
  const events: NativeEvent[] = [];
  for (const row of rows) {
    const agentId = row.agentId;
    if (!validId(agentId)) continue;
    const existing = parent.existing?.find((a) => a.nativeSessionId === sessionId && a.nativeAgentId === agentId);
    const head = { harness: HARNESS, nativeSessionId: sessionId, nativeAgentId: agentId, invocationId: '', historyImport: true };
    events.push({ ...head, type: 'discovered' });
    let unmapped = false;
    for (const [messageIndex, message] of (row.messages || []).entries()) {
      const role = message.type === 'assistant' ? 'assistant' : (message.type === 'user' ? 'user' : '');
      if (!role) continue;
      for (const event of mapContentBlocks(head, message, role)) {
        const key = event.type === 'message' ? JSON.stringify(['message', '', event.nativeMessageId, event.blockIndex]) : JSON.stringify(['tool', '', event.nativeToolId]);
        const invocationId = existing?.nativeInvocations?.[key] || (existing?.invocationCount <= 1 ? existing?.invocationAliases?.[message.parent_tool_use_id] : '') || '';
        if (!invocationId) unmapped = true;
        events.push({ ...event, invocationId, nativeOrder: messageIndex * 10000 + (event.blockIndex || 0) });
      }
    }
    events.push({ ...head, invocationId: existing?.currentInvocationId || '', type: 'history_completeness',
      completeness: !row.messages?.length ? 'unavailable' : row.truncated || unmapped ? 'partial' : 'complete',
      reason: !row.messages?.length ? 'no transcript on disk (retention or missing)' : row.truncated ? 'read limit' : unmapped ? 'SDK history omits run identity; unmatched messages have unknown invocation' : '',
    });
  }
  return events;
}

const SESSION_FILE_ID_RE = /^[A-Za-z0-9-]{1,128}$/;

/**
 * Cheap change signature of the subagent transcripts of one parent session: name, size and
 * mtime of every `<config>/projects/<cwd>/<session>/subagents/*.jsonl`. Reading the history
 * itself forks the SDK reader and re-ingests every message, so the service only does it when
 * this signature changed. Returns '' when the layout cannot be confirmed (the caller then
 * reads as before) and 'none' when the session has no subagent transcripts yet.
 */
export async function claudeSubagentFreshnessKey(parent: ClaudeHistoryParent, deps: {
  env?: Record<string, string | undefined>,
} = {}): Promise<string> {
  const sessionId = str(parent.claudeSessionId);
  const cwd = str(parent.workspaceFolder);
  if (!SESSION_FILE_ID_RE.test(sessionId) || !cwd) return '';
  const authMode = parent.claudeSessionAuthMode === 'subscription' ? 'subscription' : parent.claudeSessionAuthMode === 'api-key' ? 'api-key' : undefined;
  let env: Record<string, string | undefined>;
  try { env = deps.env || buildClaudeProcessEnv({ authMode, credentialProfile: claudeProfileRefOf(parent) }); } catch (error) {
    if (parent.credentialProfileId) return '';
    throw error;
  }
  const configDir = str(env.CLAUDE_CONFIG_DIR) || path.join(os.homedir(), '.claude');
  // Claude Code names a project directory after its cwd with every non-alphanumeric character as '-'.
  const projectDir = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    await fsp.stat(path.join(projectDir, `${sessionId}.jsonl`));
  } catch {
    return '';
  }
  const subagentsDir = path.join(projectDir, sessionId, 'subagents');
  let names: string[];
  try {
    names = (await fsp.readdir(subagentsDir)).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    return 'none';
  }
  const parts = await Promise.all(names.map(async (name) => {
    try {
      const st = await fsp.stat(path.join(subagentsDir, name));
      return `${name}:${st.size}:${Math.trunc(st.mtimeMs)}`;
    } catch {
      return `${name}:gone`;
    }
  }));
  return parts.join('|') || 'none';
}

/** Adapter declaration registered with the common service (no control capability exists). */
export function createClaudeNativeSubagentAdapter() {
  return defineNativeSubagentAdapter({
    harness: HARNESS,
    readOnAccess: true,
    freshnessKey: (parent: ClaudeHistoryParent) => claudeSubagentFreshnessKey(parent),
    capabilities: { discovery: true, live: true, history: true, status: true },
    readHistory: (parent: ClaudeHistoryParent) => readClaudeSubagentHistory(parent),
  });
}

/**
 * Sequential, failure-isolated live ingest for one parent chat. A persistence
 * error is logged and dropped: it must never disturb the parent turn.
 */
export function createClaudeNativeSubagentSink(ingest: (events: NativeEvent[]) => Promise<unknown>, onError: (error: unknown) => void = () => {}, loadExisting?: () => Promise<Rec[]>) {
  let capture = createClaudeSubagentCapture();
  let tail: Promise<unknown> = loadExisting ? loadExisting().then((rows) => { capture = createClaudeSubagentCapture(rows); }).catch(onError) : Promise.resolve();
  return {
    get capture() { return capture; },
    push(message: unknown): number {
      tail = tail.then(async () => {
        const events = capture.observe(message);
        if (events.length) await ingest(events);
      }).catch(onError);
      return 1;
    },
    flush: () => tail,
  };
}
