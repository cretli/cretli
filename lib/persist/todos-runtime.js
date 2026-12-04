/**
 * Runtime factory of the todos facade backend: starts EXACTLY the backend the
 * `todos-backend.json` marker selects (lib/persist/todos-backend-marker.js).
 * It never creates a store and never migrates. The server opens it once at startup through
 * `openTodosService` and closes it at shutdown with `closeTodosService`; production stays on the legacy
 * JSON backend until an operator publishes a marker (the cutover is gated by phase 4).
 *
 *   no marker          -> legacy JSON (`todos/<key>.json`)
 *   marker sqlite      -> the store file must already exist (offline migration creates it); the worker
 *                         host starts with `create: false`, the file's dataset binding must equal the
 *                         marker's generation; the row-level backend then reads and writes the rows.
 *                         Any failure leaves NO backend: there is no empty-store fallback.
 *   marker legacy-rollback -> legacy JSON over the verified rollback export (manifest hash pinned).
 */
import { fileURLToPath } from 'node:url';
import { createStorageWorkerHost } from '../storage/worker-host.js';
import { createTodosStore } from '../storage/todos-store.js';
import { WriteGateRegistry } from '../storage/maintenance-coordinator.js';
import { readControlState } from '../backup/offline/control-dir.js';
import { createLegacyJsonTodosBackend, setTodosBackend } from './todos-store.js';
import { createSqliteTodosBackend } from './todos-backend-sqlite.js';
import { assertTodosStoreFile, readTodosBackendMarker, TodosBackendError, todosSqliteDir } from './todos-backend-marker.js';
import { createRollbackLegacyTodosBackend } from './todos-backend-rollback.js';
import { readRollbackState } from '../storage/todos-migration.js';

/** Worker handler registry of the todos store. */
export const TODOS_HANDLERS_PATH = fileURLToPath(new URL('../storage/todos-store.js', import.meta.url));

/**
 * @param {{
 *   dataDir: string,
 *   controlDir?: string,
 *   writeGate?: unknown,
 *   coordinator?: Record<string, any>,
 *   hostOptions?: Record<string, unknown>,
 *   handlersPath?: string,
 *   fence?: number,
 * }} options `fence`: owner epoch, required (and strictly above the recorded mark) under the legacy-rollback marker; `writeGate` overrides the registry-backed gate (tests); production passes `controlDir`
 * @returns {Promise<{ backend: import('./todos-store.js').TodosBackend, backendKind: 'legacy' | 'sqlite' | 'legacy-rollback', marker: Record<string, any>, close: () => Promise<void> }>}
 */
export async function openTodosRuntime(options) {
  const marker = readTodosBackendMarker(options.dataDir);
  if (marker.backend === 'legacy') {
    return { backend: createLegacyJsonTodosBackend(), backendKind: 'legacy', marker, close: async () => {} };
  }
  if (marker.backend === 'legacy-rollback') {
    const backend = /** @type {any} */ (createRollbackLegacyTodosBackend)({ dataDir: options.dataDir, marker, fence: /** @type {number} */ (options.fence) });
    return { backend, backendKind: 'legacy-rollback', marker, close: async () => {} };
  }
  assertTodosStoreFile(options.dataDir, marker);
  const datasetGeneration = /** @type {string} */ (marker.datasetGeneration);
  let writeGate = options.writeGate;
  if (!writeGate) {
    if (typeof options.controlDir !== 'string') throw new TypeError('The sqlite todos backend needs controlDir (or a test writeGate)');
    const registry = new WriteGateRegistry();
    registry.startWriter('todos-runtime', 'store.todos');
    writeGate = { controlDir: options.controlDir, registry, writerId: 'todos-runtime', fence: readControlState(options.controlDir).fence };
  }
  // `create: false` comes last: no host option can turn the runtime into a store creator.
  const host = createStorageWorkerHost({
    handlersPath: options.handlersPath ?? TODOS_HANDLERS_PATH, ...options.hostOptions,
    dbDir: todosSqliteDir(options.dataDir), filename: /** @type {string} */ (marker.storeFile), create: false, writeGate,
  });
  /** @type {ReturnType<typeof createSqliteTodosBackend> | null} */
  let backend = null;
  const closeAll = async () => {
    backend?.close();
    await host.close().catch(() => {});
  };
  try {
    await host.start();
    const probe = createTodosStore({ host, datasetGeneration, writeGate });
    try {
      await probe.verifyDataset({ datasetGeneration });
    } catch (error) {
      const kind = /** @type {any} */ (error)?.details?.conflictKind;
      if (kind === 'todo_store_unbound' || kind === 'todo_generation_mismatch') {
        throw new TodosBackendError(kind, 'The todos store file is not bound to the dataset generation the marker selects', { datasetGeneration });
      }
      throw error;
    }
    let guarded = host;
    if (options.coordinator) {
      await options.coordinator.activate(host);
      guarded = options.coordinator.guardHost(host);
    }
    const store = createTodosStore({ host: guarded, datasetGeneration, writeGate });
    backend = createSqliteTodosBackend({ store, dataDir: options.dataDir });
    return {
      backend, backendKind: 'sqlite', marker,
      close: async () => { await closeAll(); },
    };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

/**
 * A backend that refuses every call. Installed when a non-legacy marker could not be opened and after the
 * service closed, so no caller can fall back to (or keep writing) the legacy JSON documents while the marker
 * names another backend.
 *
 * @param {string} code
 * @param {string} message
 * @returns {import('./todos-store.js').TodosBackend}
 */
export function createUnavailableTodosBackend(code, message) {
  return /** @type {any} */ (new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return () => { throw new TodosBackendError(code, message, { method: String(prop) }); };
    },
  }));
}

/** @type {{ runtime: Awaited<ReturnType<typeof openTodosRuntime>>, previous: import('./todos-store.js').TodosBackend } | null} */
let service = null;
/** @type {Promise<unknown> | null} */
let serviceOpening = null;

/**
 * Open the process-wide todos backend selected by the marker and install it behind the facade
 * (`lib/persist/todos-store.js`). Fail-closed:
 *   no marker              -> legacy JSON (the default facade backend stays installed; nothing is started);
 *   marker sqlite          -> the existing, bound store file; a missing/empty/unbound/corrupt file throws and
 *                             NO backend is usable (an unavailable backend is installed, never an empty store
 *                             and never a JSON fallback);
 *   marker legacy-rollback -> the verified rollback runtime with an owner fence one above the recorded mark.
 * The caller (server.js) must stop the process when this throws.
 *
 * @param {Parameters<typeof openTodosRuntime>[0]} options
 * @returns {Promise<{ backendKind: 'legacy' | 'sqlite' | 'legacy-rollback', marker: Record<string, any> }>}
 */
export async function openTodosService(options) {
  if (serviceOpening) await serviceOpening.catch(() => {});
  if (service) throw new TodosBackendError('todos_service_open', 'The todos backend is already open in this process', { backendKind: service.runtime.backendKind });
  const opening = (async () => {
    let marker;
    try {
      marker = readTodosBackendMarker(options.dataDir);
    } catch (error) {
      setTodosBackend(createUnavailableTodosBackend('todos_backend_unavailable', 'The todos backend marker is unreadable; the server refused to start it'));
      throw error;
    }
    if (marker.backend === 'legacy') return { backendKind: /** @type {const} */ ('legacy'), marker };
    let fence = options.fence;
    try {
      if (marker.backend === 'legacy-rollback' && fence === undefined) fence = readRollbackState(options.dataDir).fence + 1;
      const runtime = await openTodosRuntime({ ...options, fence });
      const previous = setTodosBackend(runtime.backend);
      service = { runtime, previous };
      return { backendKind: runtime.backendKind, marker: runtime.marker };
    } catch (error) {
      setTodosBackend(createUnavailableTodosBackend('todos_backend_unavailable', `The ${marker.backend} todos backend could not be opened; the server refused to start it`));
      throw error;
    }
  })();
  serviceOpening = opening;
  try {
    return await opening;
  } finally {
    serviceOpening = null;
  }
}

/**
 * Close the backend opened by `openTodosService` (server shutdown): the worker host is closed (its
 * connection checkpoints and closes the store) and an unavailable backend is installed, so a late caller
 * fails instead of writing JSON behind a sqlite marker. A no-op under the legacy backend.
 */
export async function closeTodosService() {
  if (serviceOpening) await serviceOpening.catch(() => {});
  const installed = service;
  service = null;
  if (!installed) return { closed: false };
  setTodosBackend(createUnavailableTodosBackend('todos_backend_closed', 'The todos backend was closed (server shutdown)'));
  await installed.runtime.close();
  return { closed: true, backendKind: installed.runtime.backendKind };
}

/** Test seam: forget the service and restore the legacy JSON backend. Production never calls it. */
export function resetTodosServiceForTests() {
  service = null;
  serviceOpening = null;
  setTodosBackend(createLegacyJsonTodosBackend());
}
