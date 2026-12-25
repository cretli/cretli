import { assertCodexProfileLive, type CodexProfileContext } from './codex-profile.ts';
import { spawn, type ChildProcessByStdio, type SpawnOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { createInterface, type Interface } from 'node:readline';

/** Child spawned with piped stdin/stdout; stderr is piped for diagnostics when available. */
export type CodexAppServerChild = ChildProcessByStdio<Writable, Readable, Readable | null>;
export type CodexAppServerSpawn = (command: string, args: string[], options: SpawnOptions) => CodexAppServerChild;

/** JSON-RPC message in either direction (loose view; only read fields are listed). */
export interface CodexRpcMessage {
  id?: number | string | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message?: string };
}

/** Thread options passed to `thread/start` / `thread/resume`. */
export interface CodexAppServerThreadOptions {
  workingDirectory: string;
  model: string;
  approvalPolicy: string;
  sandboxMode: string;
  modelReasoningEffort?: string;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Same-turn steering uses app-server by default; `0` restores the exec SDK. */
export function isCodexAppServerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CRETLI_CODEX_APP_SERVER !== '0';
}

/**
 * True for the error Codex returns when a saved thread id has no rollout any
 * more (deleted, rotated, or another CODEX_HOME): the thread cannot resume.
 */
export function isMissingCodexRolloutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no rollout found for thread id/i.test(message);
}

/** Default per-request timeout for app-server JSON-RPC calls. */
export const CODEX_APP_SERVER_REQUEST_TIMEOUT_MS = 30000;
/** Grace period after stdin EOF + SIGTERM before escalating to SIGKILL on `close()`. */
export const CODEX_APP_SERVER_CLOSE_GRACE_MS = 5000;

/** Error code of an app-server request that got no answer in time. */
export const CODEX_RPC_TIMEOUT_CODE = 'codex_rpc_timeout';
/** Bytes of app-server stderr kept for diagnostics (tail only). */
const STDERR_TAIL_LIMIT = 4000;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;

/**
 * True when the app-server never finished its `initialize` handshake: the
 * process stalled or died during startup, before any thread or turn existed,
 * so a fresh process can safely retry.
 */
export function isCodexAppServerStartupFailure(error: unknown): boolean {
  const failure = error as { code?: unknown; method?: unknown; message?: unknown } | null;
  if (failure?.code === CODEX_RPC_TIMEOUT_CODE) return failure.method === 'initialize';
  return /^Codex RPC timeout: initialize$/.test(String(failure?.message ?? ''));
}

/** Line-delimited app-server RPC connection, owned by one room turn. */
export class CodexAppServer {
  pending = new Map<number | string, PendingRequest>();
  requestTimeoutMs: number;
  failure: Error | null = null;
  nextId = 0;
  onEvent: (event: CodexRpcMessage) => void;
  child: CodexAppServerChild;
  lines: Interface;
  apiKey?: string;
  closed: Promise<void>;
  /** Exit code / signal once the child has closed, for diagnostics. */
  exitInfo = '';
  /** Whether the `initialize` handshake was answered. */
  initialized = false;
  stderrBuffer = '';
  readonly profile?: CodexProfileContext;
  readonly profileKey: string;
  private closing = false;
  private childExited = false;
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  // `declare` keeps these absent until first assigned, as in the JS original.
  declare threadId?: string;
  declare sessionId?: string;
  declare turnId?: string;
  declare rejectTurn?: (error: Error) => void;

  constructor({ cli = 'codex', env, apiKey, profile, spawnFn = spawn as CodexAppServerSpawn, onEvent = () => {}, requestTimeoutMs = CODEX_APP_SERVER_REQUEST_TIMEOUT_MS }: {
    cli?: string;
    profile?: CodexProfileContext;
    env?: NodeJS.ProcessEnv;
    apiKey?: string;
    spawnFn?: CodexAppServerSpawn;
    onEvent?: (event: CodexRpcMessage) => void;
    requestTimeoutMs?: number;
  }) {
    this.profile = profile;
    this.profileKey = profile?.key || 'legacy';
    if (profile && !profile.legacy) {
      assertCodexProfileLive(profile);
      if (env?.CODEX_HOME !== profile.homeDir) throw new Error('codex_profile_process_context_mismatch');
    }
    this.requestTimeoutMs = requestTimeoutMs;
    this.onEvent = onEvent;
    this.apiKey = apiKey;
    // API-key login must not replace a saved ChatGPT session in the shared home.
    const args = ['app-server', '--stdio', ...(apiKey ? ['-c', 'cli_auth_credentials_store="ephemeral"'] : [])];
    // stderr is drained continuously (a full pipe would block the CLI) and only
    // its tail is kept: the CLI logs its startup errors there, which is the only
    // way to tell why a handshake stalled.
    this.child = spawnFn(cli, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderrBuffer = (this.stderrBuffer + String(chunk)).slice(-STDERR_TAIL_LIMIT);
    });
    this.child.stderr?.on('error', () => {});
    this.closed = new Promise(resolve => { this.child.once('close', () => resolve()); });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', (line) => {
      let message: CodexRpcMessage;
      try { message = JSON.parse(line); } catch { return; }
      // Incoming requests have their own id space, which may overlap ours.
      if (message.method && message.id != null) {
        this.send({ id: message.id, error: { code: -32601, message: 'Interactive requests are disabled' } });
      } else if (message.id != null && this.pending.has(message.id)) {
        const request = this.pending.get(message.id) as PendingRequest;
        this.pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) request.reject(new Error(message.error.message || 'Codex RPC failed'));
        else request.resolve(message.result);
      } else if (message.method) this.onEvent(message);
    });
    this.child.on('error', (error: Error) => this.fail(error));
    this.child.once('exit', () => this.markChildExited());
    this.child.on('close', (code: number | null, signal: string | null) => {
      this.markChildExited();
      this.exitInfo = signal ? `signal ${signal}` : code == null ? '' : `exit code ${code}`;
      this.fail(new Error(`Codex app-server closed${this.exitInfo ? ` (${this.exitInfo})` : ''}`));
    });
    this.child.stdin.on('error', (error: Error) => this.fail(error));
  }
  send(message: CodexRpcMessage): void { this.child.stdin.write(`${JSON.stringify(message)}\n`); }
  request(method: string, params: unknown): Promise<any> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.profile) { try { assertCodexProfileLive(this.profile); } catch (error) { return Promise.reject(error); } }
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`Codex RPC timeout: ${method}`), { code: CODEX_RPC_TIMEOUT_CODE, method }));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  /**
   * Last stderr lines of the CLI without ANSI colours, for server logs only
   * (never shown in chat: it may carry local paths).
   */
  stderrTail(maxChars = 1200): string {
    return this.stderrBuffer.replace(ANSI_ESCAPE, '').trim().slice(-maxChars);
  }
  fail(error: Error): void {
    if (!this.failure) this.failure = error;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.rejectTurn?.(error);
  }
  /** Connection handshake without any thread: enough for read-only `thread/read`. */
  async handshake(): Promise<void> {
    await this.request('initialize', { clientInfo: { name: 'cretli', version: '1.0.0' } });
    this.initialized = true;
    this.send({ method: 'initialized', params: {} });
  }
  async initialize(
    options: CodexAppServerThreadOptions,
    threadId: string | undefined | null,
    config?: Record<string, unknown>,
    hooks: { onResumeMissing?: (error: Error) => void } = {},
  ): Promise<string> {
    await this.request('initialize', { clientInfo: { name: 'cretli', version: '1.0.0' } });
    this.initialized = true;
    this.send({ method: 'initialized', params: {} });
    // Unlike `codex exec`, app-server does not log in from CODEX_API_KEY.
    if (this.apiKey) await this.request('account/login/start', { type: 'apiKey', apiKey: this.apiKey });
    const params = {
      cwd: options.workingDirectory, model: options.model,
      approvalPolicy: options.approvalPolicy, sandbox: options.sandboxMode,
      config: { ...config, ...(options.modelReasoningEffort ? { model_reasoning_effort: options.modelReasoningEffort } : {}) },
    };
    let result;
    if (threadId) {
      try {
        result = await this.request('thread/resume', { ...params, threadId });
      } catch (error) {
        // A thread whose rollout is gone can never resume: start a fresh one
        // instead of failing every later prompt of the chat.
        if (!hooks.onResumeMissing || !isMissingCodexRolloutError(error)) throw error;
        hooks.onResumeMissing(error as Error);
        result = await this.request('thread/start', params);
      }
    } else {
      result = await this.request('thread/start', params);
    }
    const id: string = result.thread.id;
    this.threadId = id;
    this.sessionId = typeof result.thread.sessionId === 'string' ? result.thread.sessionId : id;
    return id;
  }
  input(text: string): Array<{ type: 'text'; text: string; text_elements: never[] }> { return [{ type: 'text', text, text_elements: [] }]; }
  /**
   * `observeAll` sees every notification of the connection BEFORE the parent threadId
   * filter (native subagent threads report on the same connection); it never feeds
   * `onNotification`, so child text cannot reach the parent turn.
   */
  async run(text: string, onNotification: (event: CodexRpcMessage) => void, observeAll?: (event: CodexRpcMessage) => void): Promise<any> {
    let finished = false;
    this.turnId = undefined;
    const completed = new Promise<any>((resolve, reject) => {
      this.rejectTurn = reject;
      this.onEvent = (event) => {
        try { observeAll?.(event); } catch { /* Observation must never break the parent turn. */ }
        if (event.params?.threadId && event.params.threadId !== this.threadId) return;
        if (event.method === 'turn/started') this.turnId = event.params.turn.id;
        if (event.method === 'turn/completed') {
          finished = true;
          this.turnId = undefined;
        }
        onNotification(event);
        if (event.method === 'turn/completed') resolve(event.params.turn);
      };
    });
    // Attach rejection handling before awaiting turn/start.
    completed.catch(() => {});
    try {
      const result = await this.request('turn/start', { threadId: this.threadId, input: this.input(text) });
      // A short turn can complete before the turn/start response arrives.
      if (!finished) this.turnId = result.turn.id;
      return await completed;
    } finally {
      this.turnId = undefined;
      this.rejectTurn = undefined;
      this.onEvent = () => {};
    }
  }
  steer(text: string, expectedTurnId: string | undefined = this.turnId): Promise<any> {
    if (!this.turnId || expectedTurnId !== this.turnId) return Promise.reject(new Error('No matching active Codex turn'));
    return this.request('turn/steer', { threadId: this.threadId, expectedTurnId, input: this.input(text) });
  }
  async interrupt(): Promise<void> {
    if (!this.turnId) throw new Error('No active Codex turn');
    const turnId = this.turnId;
    const rejectTurn = this.rejectTurn;
    await this.request('turn/interrupt', { threadId: this.threadId, turnId });
    if (this.turnId === turnId) rejectTurn?.(new Error('Codex turn interrupted'));
  }
  private clearKillTimer(): void {
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
  }
  private markChildExited(): void {
    this.childExited = true;
    this.clearKillTimer();
  }
  private hasChildExited(): boolean {
    return this.childExited || this.child.exitCode != null || this.child.signalCode != null;
  }
  close(): void {
    // Fail first: end() / kill() may emit 'close' synchronously, and the first failure wins.
    this.fail(new Error('Codex connection disposed'));
    if (this.closing) return;
    this.closing = true;
    this.lines.close();
    this.child.stdin.end();
    if (this.hasChildExited()) return;
    this.child.kill('SIGTERM');
    if (this.hasChildExited()) return;
    const force = setTimeout(() => {
      this.killTimer = null;
      if (!this.hasChildExited()) this.child.kill('SIGKILL');
    }, CODEX_APP_SERVER_CLOSE_GRACE_MS);
    force.unref?.();
    this.killTimer = force;
  }
}

/** Token counters in the SDK `turn.completed.usage` shape (snake_case). */
export interface CodexTurnUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

const USAGE_FIELDS: Array<[keyof CodexTurnUsage, string]> = [
  ['input_tokens', 'inputTokens'],
  ['cached_input_tokens', 'cachedInputTokens'],
  ['output_tokens', 'outputTokens'],
  ['reasoning_output_tokens', 'reasoningOutputTokens'],
];

function readUsageCounter(breakdown: any, key: string): number {
  const value = breakdown?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Turns `thread/tokenUsage/updated` notifications into the usage the SDK path
 * reports at `turn.completed`. The app-server sends thread-wide totals plus the
 * latest call, so a turn's usage is the growth of the total since the turn began
 * (first total minus that update's own call). Returns a synthetic SDK-shaped
 * `turn.completed` event when the app-server turn completes, otherwise null.
 */
export function createCodexAppServerUsageTracker() {
  let baseline: any = null;
  let latest: any = null;
  return {
    observe(event: CodexRpcMessage): { type: 'turn.completed'; thread_id?: string; usage: CodexTurnUsage } | null {
      if (event.method === 'thread/tokenUsage/updated') {
        const total = event.params?.tokenUsage?.total;
        if (!total || typeof total !== 'object') return null;
        if (!baseline) {
          const last = event.params?.tokenUsage?.last;
          baseline = {};
          for (const [, key] of USAGE_FIELDS) baseline[key] = Math.max(0, readUsageCounter(total, key) - readUsageCounter(last, key));
        }
        latest = total;
        return null;
      }
      if (event.method !== 'turn/completed') return null;
      const total = latest;
      const start = baseline;
      baseline = null;
      latest = null;
      if (!total || event.params?.turn?.error) return null;
      const usage = {} as CodexTurnUsage;
      for (const [field, key] of USAGE_FIELDS) usage[field] = Math.max(0, readUsageCounter(total, key) - (start?.[key] ?? 0));
      return { type: 'turn.completed', thread_id: event.params?.threadId, usage };
    },
  };
}

/**
 * True for native compaction signals: the `thread/compacted` notification and a
 * completed `contextCompaction` item (an app-server may send either or both).
 */
export function isCodexAppServerCompaction(event: CodexRpcMessage): boolean {
  if (event.method === 'thread/compacted') return true;
  return event.method === 'item/completed' && event.params?.item?.type === 'contextCompaction';
}

/**
 * Runs one app-server turn through the production stream path: native usage is
 * folded into an SDK-shaped `turn.completed`, native compaction signals are
 * reported separately, and every notification (or its SDK-shaped replacement)
 * reaches `onEvent`.
 */
export function runCodexAppServerTurn(
  client: Pick<CodexAppServer, 'run'>,
  prompt: string,
  hooks: {
    observe?: (notification: CodexRpcMessage) => void;
    onCompaction?: () => void;
    onEvent: (event: CodexRpcMessage | { type: 'turn.completed'; thread_id?: string; usage: CodexTurnUsage }) => void;
    /** Every connection notification, including other threads (native subagents). */
    observeAll?: (notification: CodexRpcMessage) => void;
  },
): Promise<any> {
  const usageTracker = createCodexAppServerUsageTracker();
  return client.run(prompt, (notification) => {
    hooks.observe?.(notification);
    if (isCodexAppServerCompaction(notification)) hooks.onCompaction?.();
    hooks.onEvent(usageTracker.observe(notification) || notification);
  }, hooks.observeAll);
}
