/**
 * Periodic background worker that detects stale pending decision cards and archives them
 * (`pending -> stale`) via compare-and-swap without needing the Decisions panel to be open.
 *
 * Strictly deterministic: no LLM calls, no option execution, no `onTimeout` actions, and no
 * touching `deciding` cards (even with an expired lease — lease recovery stays manual).
 */

import { resolveDataPath } from '../runtime-paths.js';
import {
  changeDecision as defaultChangeDecision,
  listPendingDecisions as defaultListPendingDecisions,
  listPendingDecisionWorkspaces as defaultListPendingDecisionWorkspaces,
} from './decision-store.js';
import { decisionTodoIds, loadDecisionFreshness as defaultLoadDecisionFreshness } from './decision-explain.js';

export const DECISION_STALE_ARCHIVE_INTERVAL_MS = 60 * 1000;
export const DECISION_STALE_ARCHIVE_JITTER_MS = 5 * 1000;
const DEFAULT_CONCURRENCY = 4;

/**
 * Evaluate whether a pending card has a valid `expiresAt` timestamp at or before `nowMs`.
 * Missing or unparsable dates are ignored (never treated as expired).
 *
 * @param {Record<string, any>} card
 * @param {number} nowMs
 */
export function isDecisionExpired(card, nowMs) {
  if (typeof card?.expiresAt !== 'string' || !card.expiresAt.trim()) return false;
  const expiresMs = Date.parse(card.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

/**
 * Run an async worker over `items` with bounded concurrency.
 *
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} fn
 */
async function mapConcurrent(items, limit, fn) {
  if (!items.length) return;
  const workers = Math.min(Math.max(1, Math.floor(limit) || 1), items.length);
  let index = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await fn(current);
    }
  }));
}

/**
 * Sweep all workspaces with pending decisions and archive stale ones via CAS `pending -> stale`.
 *
 * @param {{
 *   dataDir?: string,
 *   now?: number | (() => number),
 *   concurrency?: number,
 *   listWorkspaces?: (dataDir: string) => Promise<string[]>,
 *   listPending?: (dataDir: string, workspaceFolder: string) => Promise<{ items: Record<string, any>[] } | Record<string, any>[]>,
 *   getTodo?: (dataDir: string, workspaceFolder: string, id: string) => Promise<any>,
 *   loadFreshness?: typeof defaultLoadDecisionFreshness,
 *   changeDecision?: typeof defaultChangeDecision,
 *   log?: (line: string) => void,
 * }} [options]
 * @returns {Promise<{ scanned: number, archived: number, skipped: number, errors: number }>}
 */
export async function sweepStaleDecisions(options = {}) {
  const dataDir = options.dataDir || resolveDataPath();
  const nowMs = typeof options.now === 'function'
    ? Number(options.now())
    : (Number.isFinite(options.now) ? Number(options.now) : Date.now());
  const nowIso = new Date(nowMs).toISOString();
  const concurrency = Number.isFinite(options.concurrency) ? Number(options.concurrency) : DEFAULT_CONCURRENCY;
  const listWorkspaces = options.listWorkspaces || defaultListPendingDecisionWorkspaces;
  const listPending = options.listPending || defaultListPendingDecisions;
  const loadFreshness = options.loadFreshness || defaultLoadDecisionFreshness;
  const changeDecision = options.changeDecision || defaultChangeDecision;
  const rawGetTodo = options.getTodo || (await import('../persist/todos-store.js')).getTodo;

  const counts = { scanned: 0, archived: 0, skipped: 0, errors: 0 };
  const workspaces = await listWorkspaces(dataDir);

  for (const workspaceFolder of Array.isArray(workspaces) ? workspaces : []) {
    if (!workspaceFolder) continue;
    let pendingItems;
    try {
      const listed = await listPending(dataDir, workspaceFolder);
      pendingItems = Array.isArray(listed) ? listed : (Array.isArray(listed?.items) ? listed.items : []);
    } catch {
      counts.errors += 1;
      continue;
    }

    /** Per-workspace, per-sweep todo read cache; failed reads are never cached as missing. */
    const todoCache = new Map();
    const cachedGetTodo = (dir, ws, id) => {
      const key = `${ws}\u0000${id}`;
      if (!todoCache.has(key)) {
        const pendingRead = Promise.resolve().then(() => rawGetTodo(dir, ws, id));
        pendingRead.catch(() => {
          if (todoCache.get(key) === pendingRead) todoCache.delete(key);
        });
        todoCache.set(key, pendingRead);
      }
      return todoCache.get(key);
    };

    await mapConcurrent(pendingItems, concurrency, async (card) => {
      counts.scanned += 1;
      if (!card || card.status !== 'pending' || !card.id || !Number.isSafeInteger(card.revision)) {
        counts.skipped += 1;
        return;
      }

      try {
        let staleReason = '';
        /** @type {Array<{ code: string, todoId?: string, from?: string, to?: string }>} */
        let reasons = [];

        if (isDecisionExpired(card, nowMs)) {
          staleReason = 'expired';
          reasons = [{ code: 'expired' }];
        } else if (decisionTodoIds(card).length > 0) {
          const { freshness } = await loadFreshness(dataDir, card, { getTodo: cachedGetTodo, strict: true });
          if (freshness?.stale) {
            staleReason = String(freshness.reason || 'stale');
            reasons = Array.isArray(freshness.reasons) ? freshness.reasons : [{ code: staleReason }];
          }
        }

        if (!staleReason) {
          counts.skipped += 1;
          return;
        }

        const updated = await changeDecision(
          dataDir,
          card.id,
          card.revision,
          'stale',
          {
            staleReason,
            archivedAt: nowIso,
            archivedBy: { kind: 'periodic-worker' },
          },
          'pending',
          {
            key: 'archived:periodic-worker',
            type: 'stale_archived',
            at: nowIso,
            snapshot: {
              staleReason,
              archivedBy: 'periodic-worker',
              reasons: reasons.slice(0, 10),
            },
          },
        );
        if (updated) counts.archived += 1;
        else counts.skipped += 1;
      } catch {
        counts.errors += 1;
      }
    });
  }

  return counts;
}

/**
 * One sweep that never throws, suitable for periodic job execution.
 *
 * @param {Parameters<typeof sweepStaleDecisions>[0]} [options]
 * @returns {Promise<{ scanned: number, archived: number, skipped: number, errors: number } | null>}
 */
export async function runDecisionStaleArchiveSweep(options = {}) {
  try {
    return await sweepStaleDecisions(options);
  } catch {
    return null;
  }
}

/**
 * Periodic job for the shared runner (`lib/periodic-job-runner.js`).
 * Reports only aggregate counters (`scanned`, `archived`, `skipped`, `errors`), never titles or ids.
 */
export const decisionStaleArchiveJob = Object.freeze({
  id: 'decision_stale_archive',
  label: 'Stale decision auto-archive',
  settingKey: '',
  intervalMs: DECISION_STALE_ARCHIVE_INTERVAL_MS,
  runOnStart: true,
  jitterMs: DECISION_STALE_ARCHIVE_JITTER_MS,
  isEnabled: () => true,
  run: async ({ now }) => runDecisionStaleArchiveSweep({ now }),
});
