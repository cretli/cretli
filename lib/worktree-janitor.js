/**
 * Worktree janitor: a periodic, unattended sweep that removes the worktrees of
 * finished todos (contract: docs/todo-worktree-contract.md, "Automatic
 * cleanup").
 *
 * It reuses `cleanupWorktrees` in `strict` mode, so only todos that are `done`
 * with current integration evidence qualify, and adds what an unattended run
 * needs on top of the manual route:
 *
 * - an activity check that also sees chats and delegations working inside the
 *   worktree without being linked in `record.chats` (unknown liveness = busy);
 * - a workspace skip while its integration lock is held, re-checked per row;
 * - a cap on removed directories per pass and one log line per pass.
 *
 * Per workspace, Settings -> Execution (`cleanup` in the execution settings)
 * picks the mode (`off` | `dry-run` | `apply`), the interval and the cap; it is
 * read on every tick, so a change needs no restart. The last pass of each
 * workspace is kept in `data/worktree-janitor-state.json` for the settings view.
 * `CRETLI_WORKTREE_JANITOR=0` disables the janitor on the whole server and
 * `=dry-run` caps every workspace at a dry run.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './persist/atomic-write.js';
import { peekChatsAsync } from './persist/chats-persist.js';
import { listActiveDelegations } from './persist/delegations-persist.js';
import { readWorktreeRegistryShared } from './persist/worktree-registry-persist.js';
import { probeChatRunLiveness } from './chat-run-service.js';
import { listIndexedChatRows } from './chat-row-index.js';
import { isActiveDelegationStatus, isDelegationSlotOccupied } from './delegation-status.js';
import { logDelegationEvent } from './delegation-log.js';
import { checkIntegrationUnlocked } from './integration-lock.js';
import { cleanupWorktrees } from './worktree-deps.js';
import { resolveWorktreeCleanupSettings } from './execution-settings.js';
import { normalizeDelegationWorkspaceKey } from './delegation-workspace-guard.js';
import { runBackgroundJob, yieldToLoop } from './periodic-job-runner.js';

/** How often the janitor checks which workspaces are due; each has its own interval. */
export const WORKTREE_JANITOR_TICK_MS = 5 * 60 * 1000;
export const WORKTREE_JANITOR_INITIAL_DELAY_MS = 5 * 60 * 1000;
export const WORKTREE_JANITOR_STATE_FILE = 'worktree-janitor-state.json';
/** Rows kept per list in the stored last-pass summary. */
const SUMMARY_LIST_LIMIT = 50;
const MODE_RANK = Object.freeze({ off: 0, 'dry-run': 1, apply: 2 });

/** Probe results that prove no run exists (the chat is gone or never ran). */
const IDLE_PROBE_REASONS = new Set(['chat_missing', 'state_missing', 'adapter_missing']);

/**
 * @param {unknown} value
 * @returns {string}
 */
function readString(value) {
  return String(value ?? '').trim();
}

/**
 * @param {string} base
 * @param {string} target
 * @returns {boolean} true when `target` is `base` or inside it
 */
function isInside(base, target) {
  if (!base || !target) return false;
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * @param {string | undefined} env
 * @returns {'off' | 'dry-run' | 'apply'}
 */
export function resolveWorktreeJanitorMode(env = process.env.CRETLI_WORKTREE_JANITOR) {
  const value = readString(env).toLowerCase();
  if (['0', 'off', 'false', 'no'].includes(value)) return 'off';
  if (['dry-run', 'dry', 'dryrun'].includes(value)) return 'dry-run';
  return 'apply';
}

/**
 * Build the "something still works in this worktree" check for one pass.
 * Busy when a chat linked to the record, or any chat whose execution folder is
 * inside the worktree / whose todo is the record's, has a live or unknown run,
 * or when an active delegation targets the worktree or the todo.
 *
 * `liveChats` / `liveDelegations` are read synchronously at call time, so the
 * check `removeWorktree` runs under the registry lock also sees a chat or
 * delegation that appeared after the async sources were loaded. A failing
 * live read counts as busy.
 *
 * @param {{
 *   chats: Record<string, any>[],
 *   delegations: Record<string, any>[],
 *   liveChats?: () => Record<string, any>[],
 *   liveDelegations?: () => Record<string, any>[],
 *   probe?: (input: { chatId?: string, chat?: Record<string, any> }) => any,
 * }} input
 * @returns {(record: Record<string, any>) => boolean}
 */
export function buildWorktreeBusyCheck(input) {
  const probe = input.probe || probeChatRunLiveness;
  const loadedChats = (input.chats || []).filter(Boolean);
  const loadedDelegations = (input.delegations || []).filter(Boolean);
  /** @param {Map<string, Record<string, any>>} chatsById @param {string} chatId */
  const chatBusy = (chatsById, chatId) => {
    if (!chatId) return false;
    try {
      const chat = chatsById.get(chatId);
      const result = probe(chat ? { chatId, chat } : { chatId });
      if (result?.known === true) return result.busy !== false;
      return !IDLE_PROBE_REASONS.has(readString(result?.reason));
    } catch {
      return true;
    }
  };
  return (record) => {
    const chatsById = new Map(loadedChats.map((chat) => [readString(chat.id), chat]));
    let delegations = loadedDelegations;
    try {
      for (const chat of (input.liveChats ? input.liveChats() : []) || []) if (chat?.id) chatsById.set(readString(chat.id), chat);
      if (input.liveDelegations) delegations = [...loadedDelegations, ...((input.liveDelegations() || []).filter(Boolean))];
    } catch {
      return true;
    }
    const worktreePath = readString(record?.worktreePath);
    const todoId = readString(record?.todoId);
    const linked = new Set((Array.isArray(record?.chats) ? record.chats : []).map(readString).filter(Boolean));
    for (const chat of chatsById.values()) {
      const folder = readString(chat.executionFolder);
      if ((folder && isInside(worktreePath, folder)) || (todoId && readString(chat.todoId) === todoId)) linked.add(readString(chat.id));
    }
    for (const chatId of linked) if (chatBusy(chatsById, chatId)) return true;
    for (const row of delegations) {
      if (!row) continue;
      let active = true;
      try {
        active = isDelegationSlotOccupied(row) || isActiveDelegationStatus(row.status);
      } catch {
        active = true;
      }
      if (!active) continue;
      const folders = [row.executionFolder, row.workspaceFolder].map(readString);
      const ids = [row.leafId, row.todoId].map(readString);
      if (folders.some((folder) => folder && isInside(worktreePath, folder)) || (todoId && ids.includes(todoId))) return true;
    }
    return false;
  };
}

/**
 * The stricter of two modes (`off` < `dry-run` < `apply`).
 *
 * @param {string} a
 * @param {string} b
 * @returns {'off' | 'dry-run' | 'apply'}
 */
function stricterMode(a, b) {
  const ra = MODE_RANK[/** @type {keyof typeof MODE_RANK} */ (a)] ?? 0;
  const rb = MODE_RANK[/** @type {keyof typeof MODE_RANK} */ (b)] ?? 0;
  return /** @type {any} */ (ra <= rb ? a : b);
}

/**
 * @param {string} dataDir
 * @returns {string}
 */
function statePath(dataDir) {
  return path.join(readString(dataDir) || 'data', WORKTREE_JANITOR_STATE_FILE);
}

/**
 * @param {string} dataDir
 * @returns {{ items: Record<string, Record<string, any>> }}
 */
export function readWorktreeJanitorState(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    if (parsed && typeof parsed.items === 'object' && parsed.items) return { items: parsed.items };
  } catch {
    // Missing or unreadable: no pass recorded yet.
  }
  return { items: {} };
}

/**
 * @param {string} dataDir
 * @param {string} workspaceFolder
 * @param {Record<string, any>} entry
 */
function writeWorkspaceState(dataDir, workspaceFolder, entry) {
  const key = normalizeDelegationWorkspaceKey(workspaceFolder);
  if (!key) return;
  try {
    const doc = readWorktreeJanitorState(dataDir);
    doc.items[key] = { ...(doc.items[key] || {}), ...entry };
    writeJsonAtomic(statePath(dataDir), { v: 1, items: doc.items });
  } catch {
    // The state file only feeds the settings view; a failed write is not fatal.
  }
}

/**
 * @param {Record<string, any>[]} rows
 * @param {(row: Record<string, any>) => Record<string, any>} pick
 */
function capped(rows, pick) {
  return rows.slice(0, SUMMARY_LIST_LIMIT).map(pick);
}

/**
 * One janitor pass. Without `force`, a workspace runs only when its interval
 * since the last completed run has elapsed. `apply: false` forces a dry run.
 *
 * @param {{
 *   dataDir: string,
 *   apply?: boolean,
 *   force?: boolean,
 *   trigger?: 'schedule' | 'manual',
 *   workspaceFolders?: string[],
 *   envMode?: 'off' | 'dry-run' | 'apply',
 *   now?: number,
 *   deps?: {
 *     loadChats?: () => Promise<Record<string, any>[]>,
 *     listDelegations?: (options: Record<string, any>) => Record<string, any>[],
 *     liveChats?: () => Record<string, any>[],
 *     probe?: (input: Record<string, any>) => any,
 *     isLocked?: (input: { dataDir: string, workspaceFolder: string }) => boolean,
 *     cleanup?: typeof cleanupWorktrees,
 *     resolveSettings?: (workspaceFolder: string) => { mode: string, intervalMinutes: number, maxRemovals: number },
 *     log?: (event: string, extra: Record<string, any>) => void,
 *   },
 * }} input
 * @returns {Promise<{ workspaces: Record<string, any>[] }>}
 */
export async function runWorktreeJanitorPass(input) {
  const deps = input.deps || {};
  const dataDir = input.dataDir;
  const persistOptions = dataDir ? { dataDir } : {};
  const isLocked = deps.isLocked || ((args) => !checkIntegrationUnlocked(args).ok);
  const cleanup = deps.cleanup || cleanupWorktrees;
  const log = deps.log || ((event, extra) => logDelegationEvent(event, {}, extra));
  const resolveSettings = deps.resolveSettings || ((folder) => resolveWorktreeCleanupSettings(folder, dataDir));
  const envMode = input.envMode || resolveWorktreeJanitorMode();
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const trigger = input.trigger || 'schedule';
  const only = Array.isArray(input.workspaceFolders)
    ? new Set(input.workspaceFolders.map((folder) => normalizeDelegationWorkspaceKey(folder)).filter(Boolean))
    : null;
  const folders = [...new Set(Object.values(readWorktreeRegistryShared(persistOptions).items || {})
    .filter((record) => !record.cleanedAt)
    .map((record) => readString(record.workspaceFolder))
    .filter(Boolean))]
    .filter((folder) => !only || only.has(normalizeDelegationWorkspaceKey(folder)));
  /** @type {Record<string, any>[]} */
  const workspaces = [];
  if (!folders.length) return { workspaces };
  const state = readWorktreeJanitorState(dataDir);
  const listDelegations = deps.listDelegations || listActiveDelegations;
  const loadActivity = async () => buildWorktreeBusyCheck({
    chats: (await (deps.loadChats || peekChatsAsync)()) || [],
    delegations: listDelegations(persistOptions) || [],
    liveChats: deps.liveChats || listIndexedChatRows,
    liveDelegations: () => listDelegations(persistOptions) || [],
    probe: deps.probe,
  });
  /** @type {((record: Record<string, any>) => boolean) | null} */
  let hasActiveAgent = null;
  // Before each directory removal: fresh sources, and a failed read is busy.
  const refreshActivity = async () => {
    try {
      return await loadActivity();
    } catch {
      return () => true;
    }
  };
  for (const workspaceFolder of folders) {
    // One workspace per slice: settings, state file and registry reads stay small between yields.
    await yieldToLoop();
    const settings = resolveSettings(workspaceFolder);
    let mode = stricterMode(envMode, settings.mode);
    if (input.apply === false) mode = stricterMode(mode, 'dry-run');
    if (mode === 'off') {
      workspaces.push({ workspaceFolder, skipped: 'disabled' });
      continue;
    }
    const last = state.items[normalizeDelegationWorkspaceKey(workspaceFolder)] || {};
    const lastRunAt = Date.parse(String(last.lastRunAt || ''));
    if (input.force !== true && Number.isFinite(lastRunAt) && now - lastRunAt < settings.intervalMinutes * 60_000) {
      workspaces.push({ workspaceFolder, skipped: 'not_due' });
      continue;
    }
    const at = new Date(now).toISOString();
    const lockArgs = { dataDir, workspaceFolder };
    if (isLocked(lockArgs)) {
      // Not a completed run: the next tick retries without waiting a full interval.
      const summary = { workspaceFolder, skipped: 'integration_locked' };
      workspaces.push(summary);
      writeWorkspaceState(dataDir, workspaceFolder, { lastPass: { at, trigger, mode, skipped: 'integration_locked' } });
      continue;
    }
    if (!hasActiveAgent) {
      try {
        hasActiveAgent = await loadActivity();
      } catch (error) {
        // Without the activity sources nothing can be proven idle: skip the pass.
        const message = error instanceof Error ? error.message : String(error);
        log('worktree-janitor-skipped', { reason: 'activity_unavailable', message });
        workspaces.push({ workspaceFolder, skipped: 'activity_unavailable', message });
        writeWorkspaceState(dataDir, workspaceFolder, { lastPass: { at, trigger, mode, skipped: 'activity_unavailable', message } });
        return { workspaces };
      }
    }
    try {
      const result = await cleanup({
        dataDir,
        workspaceFolder,
        apply: mode === 'apply',
        strict: true,
        now,
        maxRemovals: settings.maxRemovals,
        hasActiveAgent,
        refreshActivity,
        isIntegrationLocked: () => isLocked(lockArgs),
      });
      const summary = {
        workspaceFolder,
        dryRun: result.dryRun,
        candidates: result.candidates.length,
        removed: result.removed.map((row) => ({ todoId: row.todoId, reason: row.reason })),
        failed: result.failed.map((row) => ({ todoId: row.todoId, reason: row.reason, error: row.error })),
        kept: result.kept.length,
        freedBytes: result.freedBytes,
        ...(result.stopped ? { stopped: result.stopped } : {}),
      };
      workspaces.push(summary);
      if (summary.candidates || summary.failed.length) log('worktree-janitor-swept', summary);
      // `lastRunAt` drives the schedule: a run cut short by the integration lock
      // retries on the next tick, and a manual preview (forced dry run) does not
      // postpone the scheduled pass.
      const completesSchedule = result.stopped !== 'integration_locked' && input.apply !== false;
      writeWorkspaceState(dataDir, workspaceFolder, {
        ...(completesSchedule ? { lastRunAt: at } : {}),
        lastPass: {
          at,
          trigger,
          mode,
          dryRun: result.dryRun,
          candidates: result.candidates.length,
          candidateBytes: result.candidates.reduce((sum, row) => sum + (Number(row.sizeBytes) || 0), 0),
          candidateDirs: result.candidates.filter((row) => row.exists).length,
          // Existing directories first, largest first: that is what a run frees.
          candidateRows: capped(
            [...result.candidates].sort((a, b) => Number(Boolean(b.exists)) - Number(Boolean(a.exists)) || (Number(b.sizeBytes) || 0) - (Number(a.sizeBytes) || 0)),
            (row) => ({ todoId: row.todoId, title: row.title, reason: row.reason, exists: row.exists, sizeBytes: row.sizeBytes }),
          ),
          removedCount: result.removed.length,
          removed: capped(result.removed, (row) => ({ todoId: row.todoId, title: row.title, reason: row.reason })),
          failedCount: result.failed.length,
          failed: capped(result.failed, (row) => ({ todoId: row.todoId, title: row.title, error: row.error })),
          kept: result.kept.length,
          freedBytes: result.freedBytes,
          ...(result.stopped ? { stopped: result.stopped } : {}),
        },
      });
    } catch (error) {
      // A failed todo read (strict mode) or registry error skips this workspace only.
      const message = error instanceof Error ? error.message : String(error);
      workspaces.push({ workspaceFolder, skipped: 'error', message });
      log('worktree-janitor-skipped', { workspaceFolder, reason: 'error', message });
      writeWorkspaceState(dataDir, workspaceFolder, { lastPass: { at, trigger, mode, skipped: 'error', message } });
    }
  }
  return { workspaces };
}

/** In-flight pass per data dir: scheduled and manual runs never overlap. */
const inFlight = new Map();

/**
 * Run a pass unless another one is still running for the same data dir.
 *
 * @param {Parameters<typeof runWorktreeJanitorPass>[0]} input
 * @returns {Promise<{ busy: true } | { busy: false, workspaces: Record<string, any>[] }>}
 */
export async function runWorktreeJanitorExclusive(input) {
  const key = readString(input.dataDir);
  if (inFlight.has(key)) return { busy: true };
  // Janitor passes are background work: their storage requests queue below interactive ones.
  const run = runBackgroundJob(() => runWorktreeJanitorPass(input));
  inFlight.set(key, run);
  try {
    const result = await run;
    return { busy: false, ...result };
  } finally {
    inFlight.delete(key);
  }
}

/**
 * Start a pass in the background unless one is already running. Failures are
 * logged; the pass records its own outcome in the state file.
 *
 * @param {Parameters<typeof runWorktreeJanitorPass>[0]} input
 * @returns {boolean} false when another pass is still running
 */
export function startWorktreeJanitorRun(input) {
  if (inFlight.has(readString(input.dataDir))) return false;
  runWorktreeJanitorExclusive(input).catch((error) => {
    logDelegationEvent('worktree-janitor-skipped', {}, { reason: 'pass_failed', message: error instanceof Error ? error.message : String(error) });
  });
  return true;
}

/**
 * Janitor view of one workspace for the settings panel.
 *
 * @param {{ dataDir: string, workspaceFolder: string, now?: number, envMode?: 'off' | 'dry-run' | 'apply' }} input
 * @returns {{ envMode: string, settings: Record<string, any>, effectiveMode: string, running: boolean, started: boolean, lastRunAt: string, lastPass: Record<string, any> | null, nextDueAt: string }}
 */
export function readWorktreeJanitorStatus(input) {
  const envMode = input.envMode || resolveWorktreeJanitorMode();
  const settings = resolveWorktreeCleanupSettings(input.workspaceFolder, input.dataDir);
  const effectiveMode = stricterMode(envMode, settings.mode);
  const entry = readWorktreeJanitorState(input.dataDir).items[normalizeDelegationWorkspaceKey(input.workspaceFolder)] || {};
  const lastRunAt = readString(entry.lastRunAt);
  const lastMs = Date.parse(lastRunAt);
  const janitor = janitors.get(readString(input.dataDir));
  const started = Boolean(janitor);
  let nextDueAt = '';
  if (janitor && effectiveMode !== 'off') {
    // The workspace is due after its interval, but only a tick runs it: report
    // the first tick at or after the due time.
    const now = input.now ?? Date.now();
    const due = Number.isFinite(lastMs) ? lastMs + settings.intervalMinutes * 60_000 : now;
    const steps = Math.max(0, Math.ceil((Math.max(due, janitor.nextTickAt) - janitor.nextTickAt) / janitor.tickMs));
    nextDueAt = new Date(janitor.nextTickAt + steps * janitor.tickMs).toISOString();
  }
  return {
    envMode,
    settings,
    effectiveMode,
    running: inFlight.has(readString(input.dataDir)),
    started,
    lastRunAt,
    lastPass: entry.lastPass || null,
    nextDueAt,
  };
}

/** @type {Map<string, { timer: any, tickMs: number, nextTickAt: number, stop: () => void }>} */
const janitors = new Map();

/**
 * Start the periodic janitor once per data dir (timers are `unref`ed). Every
 * tick runs the workspaces whose own interval has elapsed.
 *
 * @param {{ dataDir: string, tickMs?: number, initialDelayMs?: number, mode?: 'off' | 'dry-run' | 'apply' }} input
 * @returns {{ stop: () => void } | null} null when disabled by the environment
 */
export function startWorktreeJanitor(input) {
  const mode = input.mode || resolveWorktreeJanitorMode();
  if (mode === 'off') return null;
  const key = readString(input.dataDir);
  const existing = janitors.get(key);
  if (existing) return existing;
  const tickMs = input.tickMs ?? WORKTREE_JANITOR_TICK_MS;
  const initialDelayMs = input.initialDelayMs ?? WORKTREE_JANITOR_INITIAL_DELAY_MS;
  let nextTickAt = Date.now() + initialDelayMs;
  const tick = async () => {
    nextTickAt = Date.now() + tickMs;
    try {
      await runWorktreeJanitorExclusive({ dataDir: input.dataDir, envMode: mode, trigger: 'schedule' });
    } catch (error) {
      logDelegationEvent('worktree-janitor-skipped', {}, { reason: 'pass_failed', message: error instanceof Error ? error.message : String(error) });
    }
  };
  /** @type {any} */
  let timer = setTimeout(function first() {
    void tick();
    timer = setInterval(() => { void tick(); }, tickMs);
    timer.unref?.();
  }, initialDelayMs);
  timer.unref?.();
  const entry = {
    get timer() { return timer; },
    tickMs,
    get nextTickAt() { return nextTickAt; },
    stop: () => {
      clearTimeout(timer);
      clearInterval(timer);
      janitors.delete(key);
    },
  };
  janitors.set(key, entry);
  return entry;
}
