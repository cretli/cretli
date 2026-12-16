/**
 * Process-wide chat search service: opens the index runtime (lib/persist/chat-search-runtime.js) with the history
 * store as its read-only source and starts the indexer (lib/chat-search/indexer.js).
 *
 * Started from the server's deferred boot after the history backend is open. A failure to open the index never
 * blocks boot or history writes: the service stays `unavailable` and the status route reports it.
 */
import path from 'node:path';
import { openChatSearchRuntime } from '../persist/chat-search-runtime.js';
import { readControlState, isRestorePaused, resolveControlDir } from '../backup/offline/control-dir.js';
import { DEFAULT_STORAGE_DB_FILENAME } from '../storage/db-lifecycle.js';
import { createChatSearchIndexer } from './indexer.js';

/** @type {{ runtime: any, indexer: ReturnType<typeof createChatSearchIndexer> } | null} */
let current = null;
/** @type {{ code: string | null, message: string } | null} */
let openError = null;

/**
 * @param {{
 *   dataDir: string,
 *   controlDir?: string,
 *   historyDbDir?: string,
 *   backendKind: () => string,
 *   loadChatRows?: () => Promise<Record<string, any>[]>,
 *   getChatRows?: (ids: string[]) => Promise<Record<string, any>[]>,
 *   log?: (message: string) => void,
 *   runtimeOptions?: Record<string, unknown>,
 *   indexerOptions?: Record<string, unknown>,
 * }} options
 */
export async function startChatSearchService(options) {
  if (current) return current;
  const controlDir = resolveControlDir(options.dataDir, options.controlDir);
  const historyDbDir = options.historyDbDir ?? path.join(options.dataDir, 'storage');
  try {
    const runtime = await openChatSearchRuntime({
      dataDir: options.dataDir, controlDir,
      sourceFile: path.join(historyDbDir, DEFAULT_STORAGE_DB_FILENAME),
      legacyDir: path.join(options.dataDir, 'chat-history'),
      ...options.runtimeOptions,
    });
    const indexer = createChatSearchIndexer({
      store: runtime.store,
      backendKind: options.backendKind,
      controlGeneration: () => readControlState(controlDir).datasetGeneration ?? '',
      isPaused: () => { try { return isRestorePaused(controlDir); } catch { return true; } },
      loadChatRows: options.loadChatRows,
      getChatRows: options.getChatRows,
      legacyDir: path.join(options.dataDir, 'chat-history'),
      log: options.log,
      ...options.indexerOptions,
    });
    current = { runtime, indexer };
    openError = null;
    void indexer.start().catch((error) => options.log?.(`chat search: initial sweep failed: ${error?.message || error}`));
    return current;
  } catch (error) {
    openError = { code: /** @type {any} */ (error)?.code ?? null, message: String(/** @type {any} */ (error)?.message ?? error) };
    throw error;
  }
}

/** @returns {ReturnType<typeof createChatSearchIndexer> | null} */
export function getChatSearchIndexer() {
  return current?.indexer ?? null;
}

/**
 * Ranked chat search on the live index (lib/chat-search/query.js), executed in the index worker. Callers (MCP
 * `chat_find`, HTTP search) resolve access scope first and pass it as `filters.workspaces`.
 * Throws `index_unavailable` when the index runtime is not open.
 *
 * @param {Parameters<ReturnType<typeof import('./query.js').createChatSearchQuery>['search']>[0]} params
 */
export async function searchChats(params) {
  const store = current?.runtime?.store;
  if (!store || typeof store.search !== 'function') {
    throw Object.assign(new Error('chat search index is not available'), { code: 'index_unavailable', details: { error: openError } });
  }
  return store.search(params);
}

/** Status for the admin route, also when the index could not be opened. */
export async function getChatSearchServiceStatus() {
  if (!current) return { state: 'unavailable', stale: true, error: openError };
  return { ...(await current.indexer.status()), runtime: current.runtime.status() };
}

export async function closeChatSearchService() {
  const installed = current;
  current = null;
  if (!installed) return;
  await installed.indexer.close().catch(() => {});
  await installed.runtime.close().catch(() => {});
}

/**
 * Test seam: install a ready indexer without a runtime. `store` (optional) answers `search` like the index worker.
 * @param {any} indexer @param {{ search: (params: any) => any } | null} [store]
 */
export function setChatSearchIndexerForTests(indexer, store = null) {
  current = indexer ? { runtime: { status: () => ({ state: 'test' }), close: async () => {}, store }, indexer } : null;
  openError = null;
}
