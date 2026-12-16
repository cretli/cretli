/**
 * Worker thread that owns the single read-write connection to `chat-search.sqlite`.
 *
 * Handshake: after opening (and migrating, and verifying the dataset generation) it posts `{ type: 'ready' }`, or
 * `{ type: 'open-error', error }` and exits. Requests are `{ id, method, args, gate? }`; the reply is
 * `{ id, result }` or `{ id, error }`. Mutations carry the presenting writer's `{ controlDir, fence }`: the main
 * thread already ran the full write gate, and the worker re-checks restore pause and the fence right before the
 * transaction so a restore that lands between dispatch and execution still leaves the database untouched.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { isRestorePaused } from '../backup/offline/control-dir.js';
import { assertFence, MaintenanceError } from '../storage/maintenance-coordinator.js';
import { openChatSearchDatabase } from './schema.js';
import { CHAT_SEARCH_MUTATIONS, CHAT_SEARCH_QUERIES, createChatSearchIndexStore } from './index-store.js';
import { createChatSearchReconciler } from './reconcile.js';
import { createChatSearchQuery } from './query.js';

if (!parentPort) throw new Error('chat search worker must run in a worker thread');
const port = parentPort;

/** @param {any} error */
const wireError = (error) => ({ message: String(error?.message ?? error), code: error?.code ?? 'CHAT_SEARCH_ERROR' });

let db;
let store;
/** @type {ReturnType<typeof createChatSearchReconciler> | null} */
let reconciler = null;
try {
  db = openChatSearchDatabase(workerData.filePath, { create: false, datasetGeneration: workerData.datasetGeneration });
  const indexStore = createChatSearchIndexStore(db);
  // The reconciler reads the history store through its own read-only connection (opened lazily on first use).
  reconciler = createChatSearchReconciler({ db, store: indexStore, sourceFile: workerData.sourceFile ?? null, legacyDir: workerData.legacyDir ?? null });
  store = { ...indexStore, ...reconciler, ...createChatSearchQuery(db) };
} catch (error) {
  port.postMessage({ type: 'open-error', error: wireError(error) });
  port.close();
}

const mutations = new Set(CHAT_SEARCH_MUTATIONS);
const queries = new Set(CHAT_SEARCH_QUERIES);

/** @param {any} gate */
function recheckGate(gate) {
  // Only a runtime opened with WRITE_GATE_TEST_EXEMPTION (isolated tests) may skip the re-check.
  if (gate === 'test-exemption' && workerData.testExemption === true) return;
  if (!gate || typeof gate.controlDir !== 'string') throw new MaintenanceError('WRITE_GATE_REQUIRED', 'chat search mutation arrived without a write gate');
  if (isRestorePaused(gate.controlDir)) throw new MaintenanceError('RESTORE_PAUSED', 'writes are held while a restore leaves the dataset paused');
  assertFence(gate.controlDir, gate.fence);
}

if (store) {
  port.on('message', (message) => {
    const { id, method, args = [], gate } = message || {};
    try {
      if (method === 'resetSource') {
        reconciler?.resetSource();
        port.postMessage({ id, result: true });
        return;
      }
      if (method === 'close') {
        reconciler?.closeSource();
        db.close();
        db = null;
        port.postMessage({ id, result: true });
        port.close();
        return;
      }
      if (!db) throw Object.assign(new Error('chat search database is closed'), { code: 'CHAT_SEARCH_CLOSED' });
      if (mutations.has(method)) recheckGate(gate);
      else if (!queries.has(method)) throw Object.assign(new Error(`unsupported chat search operation ${String(method)}`), { code: 'CHAT_SEARCH_UNSUPPORTED' });
      port.postMessage({ id, result: store[method](...args) });
    } catch (error) {
      port.postMessage({ id, error: wireError(error) });
    }
  });
  port.postMessage({ type: 'ready' });
}
