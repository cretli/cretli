/**
 * Runtime of the derived chat search index `data/storage/chat-search.sqlite`, owned by one worker thread
 * (lib/chat-search/sqlite-worker.js). Modelled on lib/persist/initiatives-runtime.js.
 *
 * Dataset declaration: a vanished file is never recreated from `fs.stat` alone. `chat-search-dataset.json` in the
 * control dir (outside restore-managed paths) records the index dataset generation and the control-state generation
 * (`readControlState().datasetGeneration`, moved by every restore) at declaration time.
 *  - No declaration, no file: first install; create the file, then declare.
 *  - No declaration, file present: open and verify the dataset binding, then declare.
 *  - Declaration current, file missing: refusal (`CHAT_SEARCH_STORE_MISSING`), never a silent empty index.
 *  - Declaration older than the control generation (a restore happened): a restored file is verified; an archive
 *    that predates the index leaves no file, which explicitly allows a fresh bootstrap. The declaration is rewritten.
 * The declaration is written only after the file exists, so a failed bootstrap never strands a "declared but
 * missing" state.
 *
 * Writes: every mutation passes the full write gate (`assertWriteAllowed`: restore pause, registered writer,
 * current fence) on the main thread before dispatch, and the worker re-checks pause and fence before its
 * transaction. The maintenance participant (`participant`) closes intake with a retryable `MAINTENANCE_ACTIVE`
 * and drains in-flight mutations for the online backup barrier.
 *
 * Lifecycle: `openChatSearchRuntime` resolves only after the worker's ready handshake. Worker loss (error, exit,
 * request timeout) moves the runtime into a sticky failed state: every pending request is rejected and every later
 * request is refused immediately with the recorded error; nothing waits on a dead worker.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { controlPaths, readControlState, readJsonStrict, resolveControlDir, writeJsonDurable } from '../backup/offline/control-dir.js';
import { OfflineDataError } from '../backup/offline/offline-errors.js';
import { assertWriteAllowed, createMutationGate, WRITE_GATE_TEST_EXEMPTION, WriteGateRegistry } from '../storage/maintenance-coordinator.js';
import { openChatSearchDatabase, resolveChatSearchPath } from '../chat-search/schema.js';
import { CHAT_SEARCH_MUTATIONS, CHAT_SEARCH_QUERIES } from '../chat-search/index-store.js';

export const CHAT_SEARCH_STORE_ID = 'store.chat-search';
export const CHAT_SEARCH_WRITER_ID = 'chat-search-runtime';
export const CHAT_SEARCH_DATASET_GENERATION = 'chat-search-v1';
export const CHAT_SEARCH_DECLARATION_FILE = 'chat-search-dataset.json';
export const CHAT_SEARCH_WORKER_PATH = fileURLToPath(new URL('../chat-search/sqlite-worker.js', import.meta.url));
export const DEFAULT_CHAT_SEARCH_START_TIMEOUT_MS = 15000;
export const DEFAULT_CHAT_SEARCH_REQUEST_TIMEOUT_MS = 60000;

/** @param {string} controlDir */
export function chatSearchDeclarationPath(controlDir) {
  return path.join(path.dirname(controlPaths(controlDir).state), CHAT_SEARCH_DECLARATION_FILE);
}

/** @param {string} file */
function hasStoreData(file) {
  try { return fs.statSync(file).size > 0; } catch { return false; }
}

/** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
function runtimeError(code, message, details) {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

/**
 * Durably record that the current control generation expects the index dataset.
 * @param {string} controlDir
 */
export function declareChatSearchDataset(controlDir) {
  const controlGeneration = readControlState(controlDir).datasetGeneration ?? null;
  writeJsonDurable(chatSearchDeclarationPath(controlDir), {
    schema: 1, datasetGeneration: CHAT_SEARCH_DATASET_GENERATION, controlGeneration, declaredAt: new Date().toISOString(),
  });
  return controlGeneration;
}

/**
 * Decide whether the index file may be created. Never writes the declaration itself: the caller declares once the
 * file is known to exist (`declare: true`).
 *
 * @param {{ dataDir: string, controlDir: string }} options
 * @returns {{ bootstrap: boolean, declare: boolean, controlGeneration: string | null }}
 * @throws {OfflineDataError} CHAT_SEARCH_STORE_MISSING | CHAT_SEARCH_DATASET_MISMATCH
 */
export function reconcileChatSearchDeclaration({ dataDir, controlDir }) {
  fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  const file = resolveChatSearchPath(dataDir);
  const declaration = readJsonStrict(chatSearchDeclarationPath(controlDir));
  const controlGeneration = readControlState(controlDir).datasetGeneration ?? null;
  const present = hasStoreData(file);
  if (!declaration) return { bootstrap: !present, declare: true, controlGeneration };
  if (declaration.datasetGeneration !== CHAT_SEARCH_DATASET_GENERATION) {
    throw new OfflineDataError('CHAT_SEARCH_DATASET_MISMATCH', `chat search dataset declaration is ${String(declaration.datasetGeneration)}, expected ${CHAT_SEARCH_DATASET_GENERATION}`);
  }
  const stale = (declaration.controlGeneration ?? null) !== controlGeneration;
  if (present) return { bootstrap: false, declare: stale, controlGeneration };
  // A restore of an archive that predates the index: an explicit, journaled reason to start empty.
  if (stale) return { bootstrap: true, declare: true, controlGeneration };
  throw new OfflineDataError('CHAT_SEARCH_STORE_MISSING', 'chat search database is missing although the dataset is declared; restore it from a backup', { file });
}

/** @param {any} writeGate */
function wireGate(writeGate) {
  if (writeGate === WRITE_GATE_TEST_EXEMPTION) return 'test-exemption';
  return { controlDir: writeGate.controlDir, fence: writeGate.fence };
}

/**
 * Main-thread client of the worker: handshake, request routing, write gate, maintenance participant and the
 * sticky failure state.
 *
 * @param {Worker} worker
 * @param {{ writeGate: any, startTimeoutMs?: number, requestTimeoutMs?: number }} options
 */
export function createChatSearchWorkerClient(worker, options) {
  const { writeGate } = options;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_CHAT_SEARCH_START_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_CHAT_SEARCH_REQUEST_TIMEOUT_MS;
  /** @type {'starting' | 'ready' | 'closing' | 'closed' | 'failed'} */
  let state = 'starting';
  /** @type {Error | null} */
  let failure = null;
  /** @type {Map<string, { resolve: (v: any) => void, reject: (e: Error) => void, exit: (() => void) | null, timer: NodeJS.Timeout }>} */
  const pending = new Map();
  const gate = createMutationGate({ id: CHAT_SEARCH_WRITER_ID, kind: 'background', covers: [CHAT_SEARCH_STORE_ID], certified: true });

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  const startTimer = setTimeout(() => {
    fail(runtimeError('CHAT_SEARCH_START_TIMEOUT', `chat search worker did not become ready within ${startTimeoutMs} ms`));
  }, startTimeoutMs);

  /** @param {Error} error */
  function fail(error) {
    if (state === 'failed' || state === 'closed') return;
    state = 'failed';
    failure = error;
    clearTimeout(startTimer);
    rejectReady(error);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.exit?.();
      request.reject(error);
    }
    pending.clear();
    worker.terminate().catch(() => {});
  }

  worker.on('message', (message) => {
    if (message?.type === 'ready') {
      if (state !== 'starting') return;
      state = 'ready';
      clearTimeout(startTimer);
      resolveReady();
      return;
    }
    if (message?.type === 'open-error') {
      fail(runtimeError(message.error?.code || 'CHAT_SEARCH_OPEN_FAILED', message.error?.message || 'chat search database failed to open'));
      return;
    }
    const request = pending.get(message?.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    request.exit?.();
    if (message.error) request.reject(runtimeError(message.error.code || 'CHAT_SEARCH_ERROR', message.error.message));
    else request.resolve(message.result);
  });
  worker.on('error', (error) => fail(Object.assign(error instanceof Error ? error : new Error(String(error)), { code: /** @type {any} */ (error)?.code || 'CHAT_SEARCH_WORKER_ERROR' })));
  worker.on('exit', (code) => {
    if (state === 'closed') return;
    if (state === 'closing' && pending.size === 0) { state = 'closed'; return; }
    fail(runtimeError('CHAT_SEARCH_WORKER_EXIT', `chat search worker exited with code ${code}`, { exitCode: code }));
  });

  /** @param {string} method @param {unknown[]} args @param {{ internal?: boolean }} [opts] */
  function call(method, args, opts = {}) {
    return new Promise((resolve, reject) => {
      if (state === 'failed') return reject(failure);
      if (state === 'starting') return reject(runtimeError('CHAT_SEARCH_NOT_READY', 'chat search worker is not ready'));
      if ((state === 'closing' && !opts.internal) || state === 'closed') return reject(runtimeError('CHAT_SEARCH_CLOSED', 'chat search runtime is closed'));
      const mutation = CHAT_SEARCH_MUTATIONS.includes(method);
      /** @type {(() => void) | null} */
      let exit = null;
      if (mutation) {
        try {
          exit = gate.enter();
          assertWriteAllowed(writeGate);
        } catch (error) {
          exit?.();
          return reject(error);
        }
      }
      const id = randomUUID();
      const timer = setTimeout(() => {
        fail(runtimeError('CHAT_SEARCH_REQUEST_TIMEOUT', `chat search ${method} did not answer within ${requestTimeoutMs} ms`, { method }));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, exit, timer });
      try {
        worker.postMessage({ id, method, args, ...(mutation ? { gate: wireGate(writeGate) } : {}) });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        exit?.();
        reject(error);
      }
    });
  }

  const store = Object.freeze(Object.fromEntries(
    // `resetSource` drops the worker's read-only history connection (no index write, so it is not gated).
    [...CHAT_SEARCH_MUTATIONS, ...CHAT_SEARCH_QUERIES, 'resetSource'].map((method) => [method, (...args) => call(method, args)]),
  ));

  /** @type {import('../storage/maintenance-coordinator.js').MaintenanceParticipant} */
  const participant = {
    id: CHAT_SEARCH_WRITER_ID,
    kind: 'background',
    covers: [CHAT_SEARCH_STORE_ID],
    certified: true,
    close: () => gate.close(),
    open: () => gate.open(),
    drain: (deadlineMs) => gate.drain(deadlineMs),
  };

  async function close() {
    if (state === 'closed') return;
    if (state === 'failed' || state === 'starting') {
      clearTimeout(startTimer);
      if (state === 'starting') { state = 'closed'; rejectReady(runtimeError('CHAT_SEARCH_CLOSED', 'chat search runtime closed before it was ready')); }
      await worker.terminate().catch(() => {});
      return;
    }
    if (state === 'closing') return;
    gate.close();
    await gate.drain(Date.now() + requestTimeoutMs);
    state = 'closing';
    try { await call('close', [], { internal: true }); } catch { /* The worker is terminated below either way. */ }
    state = 'closed';
    await worker.terminate().catch(() => {});
  }

  return {
    ready,
    store,
    participant,
    close,
    status: () => ({ state, error: failure ? { code: /** @type {any} */ (failure).code ?? null, message: failure.message } : null }),
  };
}

/**
 * `sourceFile` (the history store, read-only) and `legacyDir` (legacy `chat-history/*.json`) feed the reconciler
 * (lib/chat-search/reconcile.js); without `sourceFile` only the plain index operations work.
 *
 * @param {{ dataDir: string, controlDir?: string, writeGate?: any, startTimeoutMs?: number, requestTimeoutMs?: number,
 *   workerPath?: string, sourceFile?: string | null, legacyDir?: string | null }} options
 */
export async function openChatSearchRuntime(options) {
  const controlDir = resolveControlDir(options.dataDir, options.controlDir);
  const filePath = resolveChatSearchPath(options.dataDir);
  const decision = reconcileChatSearchDeclaration({ dataDir: options.dataDir, controlDir });
  if (decision.bootstrap) {
    // A leftover zero-byte file is not data; recreate it from scratch.
    fs.rmSync(filePath, { force: true });
    openChatSearchDatabase(filePath, { create: true, datasetGeneration: CHAT_SEARCH_DATASET_GENERATION, controlGeneration: decision.controlGeneration }).close();
  }

  let writeGate = options.writeGate;
  if (!writeGate) {
    const registry = new WriteGateRegistry();
    registry.startWriter(CHAT_SEARCH_WRITER_ID, CHAT_SEARCH_STORE_ID);
    writeGate = { controlDir, registry, writerId: CHAT_SEARCH_WRITER_ID, fence: readControlState(controlDir).fence };
  }

  const worker = new Worker(options.workerPath ?? CHAT_SEARCH_WORKER_PATH, {
    workerData: {
      filePath, datasetGeneration: CHAT_SEARCH_DATASET_GENERATION, testExemption: writeGate === WRITE_GATE_TEST_EXEMPTION,
      sourceFile: options.sourceFile ?? null, legacyDir: options.legacyDir ?? null,
    },
  });
  const client = createChatSearchWorkerClient(worker, { writeGate, startTimeoutMs: options.startTimeoutMs, requestTimeoutMs: options.requestTimeoutMs });
  try {
    await client.ready;
  } catch (error) {
    await client.close();
    throw error;
  }
  // The dataset is verified by the worker; only now is it safe to declare it for this control generation.
  if (decision.declare) declareChatSearchDataset(controlDir);
  return {
    store: client.store, writeGate, participant: client.participant, status: client.status, worker, close: client.close,
    controlDir, filePath, bootstrapped: decision.bootstrap,
  };
}
