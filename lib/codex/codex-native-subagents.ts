import { resolveCodexProfileContext, codexProfileRefOf, assertCodexSessionProfile, assertCodexProfileLive, acquireCodexProfileLock } from './codex-profile.ts';
/**
 * Codex adapter for the common native-subagent model (`lib/native-subagents`).
 *
 * Verified against codex-cli 0.160.0 (app-server protocol, see docs/codex/SETUP.md):
 *  - a native child is a separate Codex THREAD. The parent thread announces it with a
 *    `subAgentActivity` item (`agentThreadId`, `agentPath`, `kind`), and the child's own
 *    notifications (`item/*`, `turn/*`, `thread/status/changed`) arrive on the SAME
 *    app-server connection tagged with the child `threadId`;
 *  - `thread/read` returns `parentThreadId`, `sessionId` and `source.subAgent.thread_spawn`
 *    for a child and works for a thread that is not loaded (no resume, no inference);
 *  - the parent's `collabAgentToolCall` does not carry the child transcript.
 *
 * Identity: nativeSessionId = root `sessionId`, nativeAgentId = child thread id,
 * invocationId = turn id. Live and history use the same ids (item id + turn id), so the
 * projection dedupes them. Nothing here starts a turn, touches the usage ledger or feeds
 * child text to the parent answer.
 */
import { CodexAppServer, isCodexAppServerEnabled, type CodexRpcMessage } from './codex-app-server.ts';
import { buildCodexClientOptions } from './codex-thread-options.ts';
import { defineNativeSubagentAdapter } from '../native-subagents/contract.js';

const HARNESS = 'codex';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:\-/]{0,199}$/;
export const CODEX_HISTORY_MAX_AGENTS = 64;
export const CODEX_HISTORY_MAX_DEPTH = 4;
export const CODEX_HISTORY_MAX_PAGES = 20;
export const CODEX_HISTORY_PAGE = 20;
export const CODEX_HISTORY_TIMEOUT_MS = 45000;
const HISTORY_PAYLOAD_LIMIT = 32 * 1024 * 1024;

type Rec = Record<string, any>;
export type NativeEvent = Rec;
const asRec = (value: unknown): Rec | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : null);
const validId = (value: unknown): value is string => typeof value === 'string' && ID_RE.test(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const TURN_STATUS: Record<string, string> = { completed: 'completed', failed: 'failed', interrupted: 'stopped' };

/** Maps one thread item into message / tool events under a fixed identity head. */
export function mapCodexItem(head: Rec, item: Rec, opts: { complete: boolean }): NativeEvent[] {
  const id = str(item.id);
  if (!validId(id)) return [];
  const type = str(item.type);
  if (type === 'userMessage' || type === 'agentMessage') {
    if (!opts.complete) return [];
    const text = type === 'agentMessage' ? str(item.text)
      : (Array.isArray(item.content) ? item.content.map((c: Rec) => str(c?.text)).filter(Boolean).join('\n') : '');
    return text ? [{ ...head, type: 'message', role: type === 'agentMessage' ? 'assistant' : 'user', nativeMessageId: id, text, final: true }] : [];
  }
  if (type === 'reasoning') {
    if (!opts.complete) return [];
    const parts = [...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])].map((x) => str(x)).filter(Boolean);
    return parts.length ? [{ ...head, type: 'message', role: 'thinking', nativeMessageId: id, text: parts.join('\n'), final: true }] : [];
  }
  let name = ''; let input: unknown = {}; let output: unknown = ''; let failed = false;
  if (type === 'commandExecution') {
    name = 'shell'; input = { command: item.command, cwd: item.cwd }; output = item.aggregatedOutput ?? '';
    failed = item.status === 'failed' || item.status === 'declined' || (Number.isInteger(item.exitCode) && item.exitCode !== 0);
  } else if (type === 'mcpToolCall') {
    name = `${str(item.server)}.${str(item.tool)}`; input = item.arguments ?? {}; output = item.error ?? item.result ?? ''; failed = item.status === 'failed' || Boolean(item.error);
  } else if (type === 'dynamicToolCall') {
    name = str(item.tool) || 'tool'; input = item.arguments ?? {}; output = item.contentItems ?? ''; failed = item.success === false;
  } else if (type === 'fileChange') {
    name = 'fileChange'; input = item.changes ?? {}; output = item.status; failed = item.status === 'failed' || item.status === 'declined';
  } else if (type === 'webSearch') {
    name = 'webSearch'; input = { query: item.query }; output = item.results ?? '';
  } else if (type === 'collabAgentToolCall') {
    name = `agent:${str(item.tool)}`; input = { prompt: item.prompt, receivers: item.receiverThreadIds }; output = item.agentsStates ?? ''; failed = item.status === 'failed';
  } else return []; // Other item kinds (plans, images, reviews) carry no transcript data we map.
  const out: NativeEvent[] = [{ ...head, type: 'tool_call', nativeToolId: id, name: name || 'tool', input }];
  if (opts.complete) out.push({ ...head, type: 'tool_result', nativeToolId: id, output, isError: failed });
  return out;
}

interface ChildState { threadId: string; parent: string; lastTurnId: string; lastSeq: number; running: boolean; discovered: boolean; turnSeq: Map<string, number> }

/**
 * Stateful, I/O-free live normalizer for one parent chat. Sees EVERY notification of the
 * app-server connection (before the parent threadId filter) and emits common-model events.
 */
export function createCodexSubagentCapture(opts: { existing?: Rec[] } = {}) {
  let rootId = ''; let sessionId = '';
  const children = new Map<string, ChildState>();
  const setRoot = (threadId: string, session?: string) => {
    if (!validId(threadId)) return;
    const nextSession = validId(session) ? session : threadId;
    if (sessionId === nextSession && rootId === threadId) return;
    children.clear();
    rootId = threadId; sessionId = nextSession;
    for (const row of opts.existing || []) {
      if (row.harness !== HARNESS || row.nativeSessionId !== sessionId || !validId(row.nativeAgentId)) continue;
      const seqs = { ...row.invocationSeqs, ...(row.currentInvocationId ? { [row.currentInvocationId]: row.currentInvocationSeq } : {}) };
      children.set(row.nativeAgentId, { threadId: row.nativeAgentId, parent: row.parentNativeAgentId || '', lastTurnId: row.currentInvocationId || '', lastSeq: row.currentInvocationSeq ?? -1, running: false, discovered: true, turnSeq: new Map(Object.entries(seqs) as Array<[string, number]>) });
    }
  };

  const headFor = (child: ChildState, turnId: string, startedAt?: number, newStart = false) => {
    let seq = child.turnSeq.get(turnId);
    if (seq === undefined && Number.isFinite(startedAt)) {
      seq = Math.max(0, Math.floor(startedAt as number));
      // Native timestamps have second precision. Only an actual new start may
      // allocate the next sequence; a late item/completion must never do so.
      if (newStart) seq = Math.max(seq, child.lastSeq + 1);
      child.turnSeq.set(turnId, seq);
    }
    // Items and late completions without native ordering never advance the head.
    if (seq !== undefined && seq > child.lastSeq) { child.lastSeq = seq; child.lastTurnId = turnId; }
    return { harness: HARNESS, nativeSessionId: sessionId, nativeAgentId: child.threadId, invocationId: turnId, ...(seq === undefined ? {} : { invocationSeq: seq }) };
  };

  function discover(threadId: string, parent: string, meta: Rec): NativeEvent[] {
    if (!validId(threadId) || threadId === rootId || !sessionId) return [];
    let child = children.get(threadId);
    if (child?.discovered && !meta.prompt && !meta.toolCallAlias) return [];
    if (!child) { child = { threadId, parent, lastTurnId: '', lastSeq: -1, running: false, discovered: false, turnSeq: new Map() }; children.set(threadId, child); }
    child.discovered = true; child.parent = parent;
    const path = str(meta.agentPath);
    return [{
      harness: HARNESS, nativeSessionId: sessionId, nativeAgentId: threadId, invocationId: '', type: 'discovered',
      task: str(meta.prompt), title: str(meta.title) || path.split('/').filter(Boolean).pop() || '', agentType: str(meta.agentRole),
      model: str(meta.model), parentNativeAgentId: parent && parent !== rootId ? parent : '',
      toolCallAlias: str(meta.toolCallAlias),
    }];
  }

  function observe(event: CodexRpcMessage): NativeEvent[] {
    const params = asRec(event.params); const method = event.method || '';
    if (!params || !sessionId) return [];
    const threadId = str(params.threadId);
    const out: NativeEvent[] = [];
    if (method === 'thread/started') {
      const thread = asRec(params.thread);
      const parent = str(thread?.parentThreadId) || str(thread?.source?.subAgent?.thread_spawn?.parent_thread_id);
      // A child thread is accepted only with a known ancestor in this connection.
      if (thread && validId(thread.id) && parent && (parent === rootId || children.has(parent))) {
        out.push(...discover(thread.id, parent, { agentPath: thread.source?.subAgent?.thread_spawn?.agent_path, title: thread.agentNickname, agentRole: thread.agentRole, model: thread.model }));
      }
      return out;
    }
    const item = asRec(params.item);
    // Parent (or nested parent) announces children through subAgentActivity / spawnAgent calls.
    if (item && (threadId === rootId || children.has(threadId))) {
      if (item.type === 'subAgentActivity' && validId(item.agentThreadId)) {
        out.push(...discover(item.agentThreadId, threadId, { agentPath: item.agentPath, toolCallAlias: item.id }));
        const child = children.get(item.agentThreadId);
        if (child && method === 'item/completed') {
          const turnId = child.lastTurnId;
          if (item.kind === 'interrupted' && turnId) out.push({ ...headFor(child, turnId), type: 'status', status: 'stopped', evidence: 'subAgentActivity:interrupted' });
        }
      } else if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
        for (const receiver of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
          out.push(...discover(receiver, threadId, { prompt: item.prompt, model: item.model, toolCallAlias: item.id }));
        }
      }
    }
    const child = children.get(threadId);
    if (!child) return out;
    const turnId = str(params.turnId) || str(params.turn?.id);
    if (method === 'turn/started' && validId(turnId)) {
      const head = headFor(child, turnId, params.turn?.startedAt, true);
      if (child.lastTurnId === turnId) child.running = true;
      out.push({ ...head, type: 'status', status: 'running', evidence: '' });
    } else if (method === 'turn/completed' && validId(turnId)) {
      if (child.lastTurnId === turnId) child.running = false;
      const status = TERMINAL(params.turn?.status);
      if (status) out.push({ ...headFor(child, turnId, params.turn?.startedAt), type: 'status', status, evidence: `turn/completed:${str(params.turn.status)}` });
    } else if ((method === 'item/started' || method === 'item/completed') && item && validId(turnId)) {
      out.push(...mapCodexItem(headFor(child, turnId), item, { complete: method === 'item/completed' }));
    }
    return out;
  }

  /** Losing observation proves no native terminal outcome. */
  function finish(evidence: string): NativeEvent[] {
    const out: NativeEvent[] = [];
    for (const child of children.values()) {
      if (child.running && child.lastTurnId) out.push({ ...headFor(child, child.lastTurnId), type: 'status', status: 'unknown', evidence });
      child.running = false;
    }
    return out;
  }
  return { observe, finish, setRoot, get rootId() { return rootId; }, get sessionId() { return sessionId; }, known: () => [...children.keys()] };
}

function TERMINAL(status: unknown): string { return TURN_STATUS[str(status)] || ''; }

/** Narrow client surface used by history reads; a test double implements the same. */
export interface CodexHistoryClient {
  request(method: string, params: unknown): Promise<any>;
  close(): void;
}

export interface CodexHistoryParent {
  id: string;
  credentialProfileId?: string;
  credentialProfileGeneration?: number;
  codexThreadId?: string;
  workspaceFolder?: string;
  existing?: Rec[];
}

/** Starts a short-lived app-server in the server-owned CODEX_HOME. No login, no thread/start. */
export async function openCodexHistoryClient(parent: CodexHistoryParent): Promise<CodexHistoryClient> {
  const profile = resolveCodexProfileContext(codexProfileRefOf(parent));
  assertCodexSessionProfile(parent, profile);
  const release = await acquireCodexProfileLock(profile);
  let options;
  try { assertCodexProfileLive(profile); options = buildCodexClientOptions({ credentialProfile: codexProfileRefOf(parent), cwd: parent.workspaceFolder || process.cwd() }); } catch (error) { release(); throw error; }
  let client: CodexAppServer;
  try { client = new CodexAppServer({ profile, cli: options.codexPathOverride, env: options.env as NodeJS.ProcessEnv, apiKey: options.apiKey, requestTimeoutMs: 15000 }); } catch (error) { release(); throw error; }
  void client.closed.then(release);
  try { await client.handshake(); if (options.apiKey) await client.request('account/login/start', { type: 'apiKey', apiKey: options.apiKey }); } catch (error) { client.close(); throw error; }
  return client;
}

async function readTurns(client: CodexHistoryClient, threadId: string, guard: <T>(value: T) => T): Promise<{ turns: Rec[]; truncated: boolean }> {
  const turns: Rec[] = []; let cursor: string | null = null; let truncated = false;
  try {
    for (let page = 0; ; page += 1) {
      if (page >= CODEX_HISTORY_MAX_PAGES) { truncated = true; break; }
      const res: Rec = guard(await client.request('thread/turns/list', { threadId, itemsView: 'full', sortDirection: 'asc', limit: CODEX_HISTORY_PAGE, ...(cursor ? { cursor } : {}) }));
      turns.push(...(Array.isArray(res?.data) ? res.data : []));
      cursor = res?.nextCursor || null;
      if (!cursor) break;
    }
    return { turns, truncated };
  } catch (error) {
    // Older protocol: the deprecated full hydration still returns the same turns.
    if (!/method not found|unknown variant|not supported|invalid request/i.test(String((error as Error)?.message))) throw error;
    const res = guard(await client.request('thread/read', { threadId, includeTurns: true }));
    return { turns: Array.isArray(res?.thread?.turns) ? res.thread.turns : [], truncated: false };
  }
}

/**
 * Read-only history: walks `thread/read` from the server-owned parent thread, follows only
 * threads whose own `parentThreadId` matches the thread it was discovered from, and never
 * accepts a client path or thread id. Bounded by agents, depth, pages and payload.
 */
export async function readCodexSubagentHistory(parent: CodexHistoryParent, deps: { open?: (parent: CodexHistoryParent) => Promise<CodexHistoryClient> } = {}): Promise<NativeEvent[]> {
  const rootThreadId = str(parent.codexThreadId);
  if (!validId(rootThreadId)) return [];
  const unavailable = (error: unknown) => Object.assign(new Error('Codex native subagent history unavailable', { cause: error }), { code: 'codex_history_unavailable' });
  const client = await (deps.open || openCodexHistoryClient)(parent).catch(error => { throw unavailable(error); });
  const timer = setTimeout(() => client.close(), CODEX_HISTORY_TIMEOUT_MS);
  let bytes = 0;
  const guard = <T>(value: T): T => { bytes += Buffer.byteLength(JSON.stringify(value) || ''); if (bytes > HISTORY_PAYLOAD_LIMIT) throw Object.assign(new Error('Codex history payload limit'), { code: 'codex_history_unavailable' }); return value; };
  try {
    const root = guard(await client.request('thread/read', { threadId: rootThreadId, includeTurns: false }))?.thread;
    if (!root || root.id !== rootThreadId || root.parentThreadId) return [];
    const sessionId = validId(root.sessionId) ? root.sessionId : rootThreadId;
    const events: NativeEvent[] = [];
    const seen = new Set<string>([rootThreadId]);
    /** Child thread id -> the thread whose items announced it; the child must confirm it. */
    const announcedBy = new Map<string, string>();
    const spawnMetadata = new Map<string, Rec>();
    const queue: Array<{ threadId: string; depth: number }> = [{ threadId: rootThreadId, depth: 0 }];
    while (queue.length) {
      const current = queue.shift() as { threadId: string; depth: number };
      const read = await readTurns(client, current.threadId, guard);
      if (current.depth > 0) {
        const thread = guard(await client.request('thread/read', { threadId: current.threadId, includeTurns: false }))?.thread;
        const spawn = thread?.source?.subAgent?.thread_spawn;
        const declaredParent = str(thread?.parentThreadId) || str(spawn?.parent_thread_id);
        // Real ancestry: the child must name the thread that announced it.
        if (!thread || thread.id !== current.threadId || declaredParent !== announcedBy.get(current.threadId)) continue;
        const head0 = { harness: HARNESS, nativeSessionId: sessionId, nativeAgentId: current.threadId, invocationId: '' };
        const metadata = spawnMetadata.get(current.threadId) || {};
        events.push({ ...head0, type: 'discovered', task: str(metadata.prompt), toolCallAlias: str(metadata.alias), title: str(thread.agentNickname) || str(spawn?.agent_path).split('/').filter(Boolean).pop() || '', agentType: str(thread.agentRole), model: str(thread.model), parentNativeAgentId: declaredParent === rootThreadId ? '' : declaredParent });
        let lastHead: Rec = head0;
        const existing = parent.existing?.find(row => row.nativeSessionId === sessionId && row.nativeAgentId === current.threadId);
        let historySeq = -1;
        for (const [turnIndex, turn] of read.turns.entries()) {
          if (!validId(turn?.id)) continue;
          // Exec history can omit timestamps. Its ascending native page order is an
          // adapter sequence, never a fabricated timestamp. Keep previously stored mappings.
          const invocationSeq = existing?.invocationSeqs?.[turn.id]
            ?? Math.max(Number.isFinite(turn.startedAt) ? Math.max(0, Math.floor(turn.startedAt)) : turnIndex, historySeq + 1);
          historySeq = Math.max(historySeq, invocationSeq);
          const head = { ...head0, invocationId: turn.id, invocationSeq };
          lastHead = head;
          for (const item of Array.isArray(turn.items) ? turn.items : []) events.push(...mapCodexItem(head, item, { complete: true }));
          // An in-progress turn gets no status: the transport cannot prove it is still running.
          const status = TERMINAL(turn.status);
          if (status) events.push({ ...head, type: 'status', status, evidence: `turn:${str(turn.status)}` });
        }
        events.push({ ...lastHead, type: 'history_completeness', completeness: !read.turns.length ? 'unavailable' : read.truncated ? 'partial' : 'complete', reason: !read.turns.length ? 'no turns available from thread history' : read.truncated ? 'read limit' : '' });
      }
      if (current.depth >= CODEX_HISTORY_MAX_DEPTH) continue;
      for (const turn of read.turns) {
        for (const item of Array.isArray(turn?.items) ? turn.items : []) {
          const ids = item?.type === 'subAgentActivity' ? [item.agentThreadId]
            : item?.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) : [];
          for (const childId of ids) {
            if (!validId(childId) || seen.has(childId) || seen.size > CODEX_HISTORY_MAX_AGENTS) continue;
            seen.add(childId);
            announcedBy.set(childId, current.threadId);
            spawnMetadata.set(childId, { alias: item.id, prompt: item.tool === 'spawnAgent' ? item.prompt : '' });
            queue.push({ threadId: childId, depth: current.depth + 1 });
          }
        }
      }
    }
    return events;
  } catch (error) {
    throw unavailable(error);
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

/** Adapter declaration registered with the common service (no control capability exists). */
export function createCodexNativeSubagentAdapter() {
  return defineNativeSubagentAdapter({
    harness: HARNESS,
    readOnAccessOnce: true,
    capabilities: { discovery: true, live: isCodexAppServerEnabled(), history: true, status: true },
    readHistory: (parent: CodexHistoryParent) => readCodexSubagentHistory(parent),
  });
}

/**
 * Sequential, failure-isolated live ingest for one parent chat. A persistence error is
 * logged and dropped: it must never disturb the parent turn.
 */
export function createCodexNativeSubagentSink(ingest: (events: NativeEvent[]) => Promise<unknown>, onError: (error: unknown) => void = () => {}, loadExisting?: () => Promise<Rec[]>) {
  let capture = createCodexSubagentCapture();
  let tail: Promise<unknown> = loadExisting ? loadExisting().then((rows) => { capture = createCodexSubagentCapture({ existing: rows }); }).catch(onError) : Promise.resolve();
  const run = (fn: () => NativeEvent[]) => { tail = tail.then(async () => { const events = fn(); if (events.length) await ingest(events); }).catch(onError); };
  return {
    get capture() { return capture; },
    setRoot(threadId: string, session?: string) { tail = tail.then(() => capture.setRoot(threadId, session)); },
    push(notification: CodexRpcMessage) { run(() => capture.observe(notification)); },
    finish(evidence: string) { run(() => capture.finish(evidence)); },
    flush: () => tail,
  };
}
