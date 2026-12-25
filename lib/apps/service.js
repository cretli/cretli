/**
 * App registry service: start/stop/restart through task runs, status, suggestions.
 *
 * Isolation rule: `stop` acts only on the run stored in this app's appId -> runId
 * mapping. A task run started any other way (for example by `/ws-task`) is never
 * touched. The one code path that signals a foreign PID is `takeover`: a confirmed
 * user action limited to the listener on the app's own port, running from inside
 * this workspace, plus the listener's confirmed ancestors (same rule). It is deliberately not
 * offered to agents.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadAppsFile, saveAppsFile, validateApp } from './schema.js';
import { buildSuggestions } from './suggestions.js';
import { terminateOwnedRun, awaitStartWork } from './run-lifecycle.js';
import { killTaskRun } from './task-launcher.js';
import { listGitWorktrees } from '../worktree/git-worktree.ts';
import { isChildProcessRegistered } from '../child-process-registry.js';
import {
  belongsToProcessTree, classifyAppPorts, detectPortConflicts, findOrphans, probeHealth, readParentPid,
} from './monitor.js';

/** A status request answers from the monitor's last pass while it is at most this old. */
const STATUS_MAX_AGE_MS = 10_000;
/** How long a workspace stays monitored after its last status request. */
const VIEWER_TTL_MS = 30_000;
/** Hard cap on the ancestor walk, as in `belongsToProcessTree`. */
const MAX_ANCESTOR_DEPTH = 64;
/** An ancestor that is a plain shell is never ended: it may be the user's own terminal. */
const SHELL_NAMES = new Set(['sh', 'bash', 'dash', 'zsh', 'fish']);
/** How long a takeover waits for the old process to release the port after SIGTERM. */
const TAKEOVER_WAIT_MS = 5_000;
const TAKEOVER_POLL_MS = 200;

/** @param {number} status @param {string} error @param {string} message @param {object} [extra] @returns {Record<string, any>} */
const fail = (status, error, message, extra = {}) => ({ ok: false, status, error, message, ...extra });

/**
 * Resolves a command-form cwd against the workspace and returns it only when the
 * real path (symlinks resolved) is an existing directory inside the workspace root
 * or inside one of `extraRoots` (linked Git worktrees of the same repository).
 *
 * @param {string} workspaceDir
 * @param {string|undefined} cwd
 * @param {string[]} [extraRoots]
 * @returns {string|null}
 */
export function resolveConfinedCwd(workspaceDir, cwd, extraRoots = []) {
  try {
    const real = fs.realpathSync(path.resolve(workspaceDir, cwd || '.'));
    const inside = (rootDir) => {
      try {
        const rel = path.relative(fs.realpathSync(rootDir), real);
        return !rel.startsWith('..') && !path.isAbsolute(rel);
      } catch {
        return false;
      }
    };
    if (![workspaceDir, ...extraRoots].some(inside)) return null;
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** Git worktrees of the workspace's repository (the checkout itself included); empty outside a repo. */
function defaultWorktreeRoots(workspaceDir) {
  try {
    return listGitWorktrees(workspaceDir).filter((w) => !w.bare).map((w) => w.path);
  } catch {
    return [];
  }
}

/**
 * True when a process runs from inside the workspace. An unreadable cwd counts as outside.
 *
 * @param {string} workspaceDir
 * @param {number} pid
 * @returns {boolean}
 */
export function processRunsInWorkspace(workspaceDir, pid) {
  try {
    const root = fs.realpathSync(workspaceDir);
    const rel = path.relative(root, fs.realpathSync(`/proc/${pid}/cwd`));
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Reads `/proc/<pid>/comm`; null when unreadable. */
function readProcComm(pid) {
  try { return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() || null; } catch { return null; }
}

/** Display command of a process (`/proc/<pid>/cmdline`, falling back to comm); capped for the payload. */
function readProcCommand(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
    if (raw) return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
  } catch { /* fall through to comm */ }
  return readProcComm(pid);
}

/**
 * @param {{
 *   getWorkspaceDir: () => string,
 *   taskRuns: Map<string, any>,
 *   launchTask: (spec: any, hooks?: any) => { runId: string, pid: number },
 *   loadTasksForWorkspace?: (input: { workspaceFolder?: string, workspaceFile?: string }) => { tasks: any[] } | null,
 *   snapshot: () => Promise<{ ok: boolean, listeners: any[], error?: string }>,
 *   state: ReturnType<typeof import('./state-store.js').createAppsStateStore>,
 *   broadcast?: (event: Record<string, any>) => void,
 *   notify?: (payload: Record<string, any>) => void | Promise<unknown>,
 *   probe?: typeof probeHealth,
 *   listWorktreeRoots?: (workspaceDir: string) => string[],
 *   parentOf?: (pid: number) => number | null,
 *   isAlive?: (pid: number) => boolean,
 *   runsInWorkspace?: (workspaceDir: string, pid: number) => boolean,
 *   readComm?: (pid: number) => string | null,
 *   readCommand?: (pid: number) => string | null,
 *   isTracked?: (pid: number) => boolean,
 *   selfPid?: number,
 *   signal?: (pid: number, signal: NodeJS.Signals) => void,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   dependencyTimeoutMs?: number,
 *   cleanupTimeoutMs?: number,
 * }} deps
 */
export function createAppsService(deps) {
  const probe = deps.probe || probeHealth;
  const listWorktreeRoots = deps.listWorktreeRoots || defaultWorktreeRoots;
  const parentOf = deps.parentOf || readParentPid;
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const isAlive = deps.isAlive || ((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const broadcast = deps.broadcast || (() => {});
  const runsInWorkspace = deps.runsInWorkspace || processRunsInWorkspace;
  const readComm = deps.readComm || readProcComm;
  const readCommand = deps.readCommand || readProcCommand;
  const isTracked = deps.isTracked || isChildProcessRegistered;
  const selfPid = () => deps.selfPid ?? process.pid;
  const signal = deps.signal || ((pid, sig) => { process.kill(pid, sig); });
  /** @type {Map<string, { signature: string, report: any, at: number, revision: number }>} */
  const lastReports = new Map();
  /** App launches waiting for prerequisite tasks. */
  const dependencyStarts = new Map();
  /** Apps with a start in flight; taken synchronously, so it covers the snapshot await. */
  const startLocks = new Set();
  const scenarioReservations = new Map();
  /** Workspaces somebody looked at lately, so the monitor follows them without any stored state. */
  /** @type {Map<string, number>} */
  const viewers = new Map();
  /** @type {Promise<any> | null} */
  let refreshing = null;
  const runtimeRevisions = new Map();

  const dirKey = (dir) => path.resolve(dir);
  const revisionOf = dir => runtimeRevisions.get(dirKey(dir)) || 0;
  const markChanged = dir => runtimeRevisions.set(dirKey(dir), revisionOf(dir) + 1);
  const runAlive = (runId) => Boolean(runId && deps.taskRuns.has(runId));

  /** Persisted starting state is only live while this process owns a dependency operation. */
  function getAppState(workspaceDir, appId) {
    const state = deps.state.get(workspaceDir, appId);
    const key = `${workspaceDir}:${appId}`;
    if (state.status === 'starting' && !dependencyStarts.has(key)) {
      return deps.state.patch(workspaceDir, appId, { status: 'stopped', runId: null, pid: null, lastChangeAt: new Date(now()).toISOString() });
    }
    return state;
  }

  /** Marks a mapped run as ended; idempotent per runId. Notifies when an autoStart app dies. */
  function handleRunEnded(workspaceDir, app, runId, reason) {
    const current = deps.state.get(workspaceDir, app.id);
    if (current.runId !== runId) return;
    markChanged(workspaceDir);
    deps.state.patch(workspaceDir, app.id, { runId: null, pid: null, status: 'exited', lastChangeAt: new Date(now()).toISOString() });
    deps.state.addError(workspaceDir, app.id, reason);
    broadcast({ type: 'appsChanged', reason: 'exited', appId: app.id, workspace: workspaceDir });
    if (app.autoStart && deps.notify) {
      Promise.resolve(deps.notify({
        category: 'system', severity: 'error',
        title: `App "${app.name}" stopped unexpectedly`,
        body: reason,
        fingerprint: `apps:died:${dirKey(workspaceDir)}:${app.id}:${runId}`,
      })).catch(() => {});
    }
  }

  /** @param {string} workspaceDir */
  function loadApps(workspaceDir) {
    const loaded = /** @type {any} */ (loadAppsFile(workspaceDir));
    if (!loaded.ok) {
      return { error: fail(400, 'apps-file-invalid', 'The .cretli/apps.json file is invalid.', { errors: loaded.errors }) };
    }
    return { apps: /** @type {any[]} */ (loaded.apps) };
  }

  /** Reaps mapped runs that disappeared without a stop through this service. */
  function reapDeadRuns(workspaceDir, apps) {
    for (const app of apps) {
      const st = getAppState(workspaceDir, app.id);
      if (st.runId && !runAlive(st.runId)) handleRunEnded(workspaceDir, app, st.runId, 'The task run ended unexpectedly.');
    }
  }

  /** Cretli's own PID and every ancestor of it; never part of an ancestor set. */
  function selfChain() {
    const chain = new Set();
    let current = selfPid();
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && current && !chain.has(current); depth += 1) {
      chain.add(current);
      // Only a chain that reaches PID 1 is known to be complete.
      if (current === 1) return { chain, complete: true };
      try { current = parentOf(current); } catch { break; }
    }
    return { chain, complete: false };
  }

  /**
   * Parents of a listener that a takeover would also end, nearest first. The walk stops, and the
   * stopping process is excluded, at the first parent that is PID 1, Cretli or one of its ancestors,
   * tracked by Cretli, outside the workspace, or a shell. It fails closed: an unreadable parent or
   * `comm`, a repeated PID or the depth cap ends the walk with what was collected so far, and an incomplete
   * Cretli protection chain (not traced up to PID 1) yields no ancestors at all.
   *
   * @param {string} workspaceDir
   * @param {number} pid
   * @returns {Array<{ pid: number, command: string }>}
   */
  function collectAncestors(workspaceDir, pid) {
    const { chain: protectedPids, complete } = selfChain();
    // Without the full protection chain Cretli's own ancestors cannot be told apart: fail closed.
    if (!complete) return [];
    const seen = new Set([pid]);
    const ancestors = [];
    let current = pid;
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      let parent;
      try { parent = parentOf(current); } catch { break; }
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      if (parent === 1 || protectedPids.has(parent) || isTracked(parent) || !runsInWorkspace(workspaceDir, parent)) break;
      const comm = readComm(parent);
      if (!comm || SHELL_NAMES.has(path.basename(comm.replace(/^-/, '')))) break;
      ancestors.push({ pid: parent, command: readCommand(parent) || comm });
      current = parent;
    }
    return ancestors;
  }

  async function buildReport(workspaceDir, snapshot) {
    const loaded = /** @type {any} */ (loadAppsFile(workspaceDir));
    if (!loaded.ok) return { workspace: workspaceDir, valid: false, errors: loaded.errors, apps: [], orphans: [] };
    reapDeadRuns(workspaceDir, loaded.apps);
    const listeners = snapshot.listeners;
    const apps = [];
    for (const app of loaded.apps) {
      const st = getAppState(workspaceDir, app.id);
      const run = runAlive(st.runId) ? deps.taskRuns.get(st.runId) : null;
      const rootPid = run?.pty?.pid ?? null;
      const ports = /** @type {any[]} */ (classifyAppPorts(app, listeners, { rootPid, parentOf }));
      for (const p of ports) {
        // Only a foreign owner can be taken over, so only it needs the ancestors the dialog confirms.
        if (p.ownedBy === 'foreign' && p.listener?.pid) p.listener.ancestors = collectAncestors(workspaceDir, p.listener.pid);
        const def = app.ports.find((x) => x.port === p.port);
        if (p.listening && def?.healthPath) {
          p.health = await probe({ bind: p.listener?.address, port: p.port, path: def.healthPath });
        }
      }
      const external = Boolean(app.start.external);
      apps.push({
        id: app.id, name: app.name, exposure: app.exposure, autoStart: Boolean(app.autoStart), external,
        status: external
          ? (ports.some((p) => p.listening) ? 'running' : 'stopped')
          : (run ? 'running' : st.status),
        runId: run ? st.runId : null, pid: rootPid,
        ...(scenarioReservations.has(`${dirKey(workspaceDir)}:${app.id}`) ? { scenarioReserved: true } : {}),
        lastChangeAt: st.lastChangeAt, errors: st.errors, ports,
        // Read-only: the chat embed (`widget_show` view `embed`) needs the declared widget view.
        ...(app.widget ? { widget: app.widget } : {}),
      });
    }
    return {
      workspace: workspaceDir, valid: true, errors: [], apps,
      orphans: snapshot.ok ? findOrphans(listeners, loaded.apps) : [],
    };
  }

  const stable = (report) => JSON.stringify(report, (k, v) => (k === 'latencyMs' ? undefined : v));

  /** @param {{ dir?: string }} [opts] */
  const resolveDir = (opts) => dirKey(opts?.dir || deps.getWorkspaceDir());

  /** Runs one listener snapshot (one `ss`) and refreshes every known workspace. Concurrent callers share it. */
  function refresh() {
    if (!refreshing) refreshing = refreshAll().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function refreshAll() {
    const revisionsAtStart = new Map(runtimeRevisions);
    const snapshot = await deps.snapshot();
    const cutoff = now() - VIEWER_TTL_MS;
    for (const [dir, at] of viewers) if (at < cutoff) viewers.delete(dir);
    const dirs = new Set([dirKey(deps.getWorkspaceDir()), ...deps.state.workspaces(), ...viewers.keys()]);
    for (const dir of dirs) {
      let report;
      try { report = await buildReport(dir, snapshot); } catch (err) {
        report = { workspace: dir, valid: false, errors: [String(err?.message || err)], apps: [], orphans: [] };
      }
      report.listenersAvailable = snapshot.ok;
      if (!snapshot.ok) report.listenersError = snapshot.error;
      const signature = stable(report);
      if (lastReports.get(dir)?.signature !== signature) broadcast({ type: 'appsChanged', reason: 'status', workspace: dir });
      lastReports.set(dir, { signature, report, at: now(), revision: revisionsAtStart.get(dir) || 0 });
    }
    return snapshot;
  }

  /** True while the monitor has something to watch: an open Apps panel or a run Cretli started. */
  function hasWatchers() {
    if (viewers.size && [...viewers.values()].some((at) => at >= now() - VIEWER_TTL_MS)) return true;
    return deps.state.workspaces().some((dir) => {
      const { apps } = loadApps(dir);
      return (apps || []).some((app) => deps.state.get(dir, app.id).runId);
    });
  }

  /** Start logic; callers hold the per-app start lock. */
  /** @param {string} appId @param {string} dir @param {{ scenarioRunId?: string, signal?: AbortSignal, deadline?: number, timeoutMs?: number, scope?: { workspaceFile: string, cwd: string } }} [opts] `scope` pins the runs to a project other than the selected one */
  async function startLocked(appId, dir, opts = {}) {
    const { scenarioRunId, signal: startSignal } = opts;
    const runScope = opts.scope ? { scope: opts.scope } : {};
    const deadline = opts.deadline ?? (opts.timeoutMs === undefined ? undefined : now() + opts.timeoutMs);
    const checkStart = () => {
      if (startSignal?.aborted) throw Object.assign(new Error('app-start-cancelled'), { code: 'app-start-cancelled', status: 499 });
      if (deadline !== undefined && now() >= deadline) throw Object.assign(new Error('app-start-timeout'), { code: 'app-start-timeout', status: 504 });
    };
    checkStart();
    const { apps, error } = loadApps(dir);
    if (error) return error;
    const app = apps.find((a) => a.id === appId);
    if (!app) return fail(404, 'app-not-found', `No app "${appId}" in .cretli/apps.json.`);
    if (scenarioRunId && (app.exposure !== 'local' || app.start.external || app.ports.some(port => !['127.0.0.1', '::1', 'localhost'].includes(port.bind)))) return fail(400, 'scenario-local-app-required', 'A finite trial requires a local app.');
    if (app.start.external) return fail(409, 'app-external', `App "${app.id}" runs outside Cretli, so Cretli cannot start it.`);
    const st = getAppState(dir, app.id);
    if (dependencyStarts.has(`${dir}:${app.id}`)) return fail(409, 'app-starting', `App "${app.id}" is starting.`);
    if (runAlive(st.runId)) return fail(409, 'app-already-running', `App "${app.id}" is already running.`, { runId: st.runId });

    const snapshot = await awaitStartWork(deps.snapshot(), { signal: startSignal, deadline, now });
    checkStart();
    const conflicts = snapshot.ok ? detectPortConflicts(app, snapshot.listeners) : [];
    if (conflicts.length) {
      return fail(409, 'port-in-use', 'A declared port is already used by another process.', { conflicts });
    }

    let spec;
    let selectedTask = null;
    let taskIndex = new Map();
    if ('taskLabel' in app.start) {
      const data = deps.loadTasksForWorkspace ? deps.loadTasksForWorkspace({ workspaceFolder: dir }) : null;
      const task = data?.tasks?.find((t) => t.label === app.start.taskLabel);
      if (!task) return fail(404, 'task-not-found', `Task "${app.start.taskLabel}" was not found in .vscode/tasks.json.`);
      selectedTask = task;
      taskIndex = new Map((data?.tasks || []).map((item) => [item.label, item]));
      spec = { label: task.label, type: task.type === 'process' ? 'process' : 'shell', command: task.command, args: task.args, cwd: task.cwd || dir, env: task.env, workspaceDir: dir, ...runScope };
    } else {
      const s = app.start;
      // A relative cwd that stays inside the workspace needs no Git lookup.
      const cwd = resolveConfinedCwd(dir, s.cwd) || resolveConfinedCwd(dir, s.cwd, listWorktreeRoots(dir));
      if (!cwd) {
        return fail(400, 'invalid-cwd', `Working directory "${s.cwd || '.'}" does not exist or is outside the workspace and its Git worktrees.`);
      }
      spec = { label: app.name, type: s.args ? 'process' : 'shell', command: s.command, args: s.args, cwd, env: s.env, workspaceDir: dir, ...runScope };
    }

    const dependencies = [];
    const visiting = new Set();
    const visited = new Set();
    const invalid = (label) => fail(400, 'task-dependency-invalid', `Task dependency "${label}" is unknown or cyclic.`);
    function visit(task) {
      const label = task?.label;
      if (visiting.has(label)) throw invalid(label);
      if (visited.has(label)) return;
      visiting.add(label);
      const labels = typeof task.dependsOn === 'string' ? [task.dependsOn] : (Array.isArray(task.dependsOn) ? task.dependsOn : []);
      for (const dependencyLabel of labels) {
        const dependency = taskIndex.get(dependencyLabel);
        if (!dependency) throw invalid(dependencyLabel);
        visit(dependency);
        if (!dependencies.includes(dependency)) dependencies.push(dependency);
      }
      visiting.delete(label);
      visited.add(label);
    }
    if (selectedTask) {
      try { visit(selectedTask); } catch (result) { return result; }
    }

    if (dependencies.length) {
      const key = `${dir}:${app.id}`;
      if (dependencyStarts.has(key)) return fail(409, 'app-starting', `App "${app.id}" is starting.`);
      const controller = new AbortController();
      const operation = { controller, runId: null, done: null, cleanupResult: null };
      let finishOperation;
      operation.done = new Promise(resolve => { finishOperation = resolve; });
      const abortStart = () => controller.abort();
      startSignal?.addEventListener('abort', abortStart, { once: true });
      if (startSignal?.aborted) controller.abort();
      markChanged(dir);
      dependencyStarts.set(key, operation);
      deps.state.patch(dir, app.id, { status: 'starting', lastChangeAt: new Date(now()).toISOString() });
      broadcast({ type: 'appsChanged', reason: 'starting', appId: app.id, workspace: dir });
      const timeoutMs = Math.min(deps.dependencyTimeoutMs || 10 * 60 * 1000, deadline === undefined ? Infinity : Math.max(0, deadline - now()));
      const startedAt = now();
      const outcome = await (async () => {
        try {
          for (const dependency of dependencies) {
            if (now() - startedAt >= timeoutMs) return fail(deadline === undefined ? 409 : 504, deadline === undefined ? 'task-dependency-timeout' : 'app-start-timeout', 'The dependency startup budget expired.');
            if (controller.signal.aborted) return fail(499, 'app-start-cancelled', `Starting app "${app.id}" was cancelled.`);
            let timer;
            const result = await Promise.race([
              new Promise((resolve) => {
                const launched = deps.launchTask({ label: dependency.label, type: dependency.type === 'process' ? 'process' : 'shell', command: dependency.command, args: dependency.args, cwd: dependency.cwd || dir, env: dependency.env, workspaceDir: dir, ...runScope }, {
                  onExit: ({ runId, exitCode }) => resolve({ runId, exitCode }),
                });
                operation.runId = launched.runId;
              }),
              new Promise((resolve) => {
                const remaining = Math.max(0, timeoutMs - (now() - startedAt));
                timer = setTimeout(() => resolve({ timeout: true }), remaining);
              }),
              new Promise((resolve) => controller.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true })),
            ]);
            clearTimeout(timer);
            if (result.timeout) {
              return fail(deadline === undefined ? 409 : 504, deadline === undefined ? 'task-dependency-timeout' : 'app-start-timeout', `Task dependency "${dependency.label}" timed out.`);
            }
            if (result.aborted) return fail(499, 'app-start-cancelled', `Starting app "${app.id}" was cancelled.`);
            operation.runId = null;
            if (result.exitCode !== 0) {
              const message = `Task dependency "${dependency.label}" exited with code ${result.exitCode}.`;
              deps.state.addError(dir, app.id, message);
              return fail(409, 'task-dependency-failed', message, { label: dependency.label, exitCode: result.exitCode });
            }
          }
        } catch (err) {
          deps.state.patch(dir, app.id, { status: 'failed', lastChangeAt: new Date(now()).toISOString() });
          deps.state.addError(dir, app.id, String(err?.message || err));
          return fail(500, 'start-failed', String(err?.message || err));
        } finally {
          startSignal?.removeEventListener('abort', abortStart);
          if (operation.runId) {
            const stopped = await terminateOwnedRun(deps.taskRuns, operation.runId, { timeoutMs: deps.cleanupTimeoutMs || 3000, now, sleep, isAlive });
            if (!stopped.ok) {
              operation.cleanupResult = stopped;
              deps.state.addError(dir, app.id, stopped.error);
              deps.state.patch(dir, app.id, { status: 'failed' });
            }
          }
          markChanged(dir);
          finishOperation();
          dependencyStarts.delete(key);
          if (deps.state.get(dir, app.id).status !== 'failed') deps.state.patch(dir, app.id, { status: 'stopped', lastChangeAt: new Date(now()).toISOString() });
        }
      })();
      if (operation.cleanupResult?.ok === false) return fail(503, 'app-cleanup-timeout', 'The dependency did not exit in time.');
      if (outcome?.ok === false) return outcome;
    }

    checkStart();
    try {
      const { runId, pid } = deps.launchTask(spec, {
        onExit: ({ runId: endedRunId }) => handleRunEnded(dir, app, endedRunId, 'The task run exited.'),
      });
      markChanged(dir);
      deps.state.patch(dir, app.id, { runId, pid, status: 'running', lastChangeAt: new Date(now()).toISOString() });
      broadcast({ type: 'appsChanged', reason: 'started', appId: app.id, workspace: dir });
      return { ok: true, runId, pid, conflictCheck: snapshot.ok ? 'ok' : 'unavailable' };
    } catch (err) {
      deps.state.patch(dir, app.id, { runId: null, pid: null, status: 'failed', lastChangeAt: new Date(now()).toISOString() });
      deps.state.addError(dir, app.id, String(err?.message || err));
      broadcast({ type: 'appsChanged', reason: 'failed', appId: app.id, workspace: dir });
      return fail(500, 'start-failed', String(err?.message || err));
    }
  }

  async function mutateApp(appId, opts, action) {
    const key = `${resolveDir(opts)}:${appId}`;
    if (scenarioReservations.has(key)) return fail(409, 'scenario-busy', 'The app is reserved for a finite trial.');
    if (startLocks.has(key)) return fail(409, 'app-starting', 'The app is already being acquired.');
    startLocks.add(key);
    try { return await action(appId, opts); }
    finally { startLocks.delete(key); }
  }
  async function takeoverLocked(appId, opts) {
    const dir = resolveDir(opts);
    const { apps, error } = loadApps(dir);
    if (error) return error;
    const app = apps.find((a) => a.id === appId);
    if (!app) return fail(404, 'app-not-found', `No app "${appId}" in .cretli/apps.json.`);
    if (app.start.external) return fail(409, 'app-external', `App "${app.id}" runs outside Cretli, so Cretli cannot start it.`);
    if (runAlive(deps.state.get(dir, app.id).runId)) return fail(409, 'app-already-running', `App "${app.id}" is already running.`);

    const snapshot = await deps.snapshot();
    if (!snapshot.ok) return fail(503, 'listeners-unavailable', 'Cretli cannot read the port owners right now.');
    const conflicts = detectPortConflicts(app, snapshot.listeners);
    if (!conflicts.length) return startLocked(appId, dir, opts);

    const listenerPids = [...new Set(conflicts.map((c) => c.pid))];
    if (listenerPids.some((pid) => !pid)) {
      return fail(409, 'takeover-stale', 'The port owner changed; review it and confirm again.', { conflicts });
    }
    // The full set is recomputed here; the confirmation must match it exactly, in both directions.
    // Outermost ancestors go first so a supervisor cannot respawn the listener.
    const pids = [...new Set([
      ...listenerPids.flatMap((pid) => collectAncestors(dir, pid).map((a) => a.pid).reverse()),
      ...listenerPids,
    ])];
    const confirmed = new Set(opts?.pids || []);
    if (confirmed.size !== pids.length || pids.some((pid) => !confirmed.has(pid))) {
      return fail(409, 'takeover-stale', 'The port owner or its parents changed; review them and confirm again.', { conflicts });
    }
    const killHint = `kill ${pids.join(' ')}`;
    if (pids.includes(selfPid()) || pids.some((pid) => !runsInWorkspace(dir, pid))) {
      return fail(403, 'takeover-outside-workspace', 'The process does not run from this workspace, so Cretli will not end it.', { conflicts, killHint });
    }

    try {
      for (const pid of pids) {
        // A supervisor that exits can take the listener with it: a process that is gone is done, not an error.
        try { signal(pid, 'SIGTERM'); } catch (err) { if (/** @type {any} */ (err)?.code !== 'ESRCH') throw err; }
      }
    } catch (err) {
      return fail(500, 'takeover-failed', String(err?.message || err), { killHint });
    }
    const ports = new Set(app.ports.map((p) => p.port));
    for (let waited = 0; waited < TAKEOVER_WAIT_MS; waited += TAKEOVER_POLL_MS) {
      await sleep(TAKEOVER_POLL_MS);
      const next = await deps.snapshot();
      if (next.ok && !next.listeners.some((l) => ports.has(l.port))) return startLocked(appId, dir, opts);
    }
    return fail(409, 'takeover-timeout', 'The process did not release the port in time.', { killHint });
  }
  async function restartLocked(appId, opts) {
    const dir = resolveDir(opts);
    if (dependencyStarts.has(`${dir}:${appId}`)) return fail(409, 'app-starting', `App "${appId}" is starting.`);
    const stopped = await service.stop(appId, opts);
    if (!stopped.ok && stopped.error !== 'app-not-running') return stopped;
    if (stopped.ok && stopped.pid) {
      for (let i = 0; i < 30 && isAlive(stopped.pid); i += 1) await sleep(100);
    }
    return startLocked(appId, dir, opts);
  }

  const service = {
    refresh,

    /** Periodic pass; idle servers skip the snapshot entirely. */
    monitorTick: async () => (hasWatchers() ? refresh() : null),

    /** @param {{ dir?: string }} [opts] */
    list(opts) {
      const dir = resolveDir(opts);
      const loaded = /** @type {any} */ (loadAppsFile(dir));
      return loaded.ok
        ? { ok: true, exists: loaded.exists, apps: loaded.apps }
        : fail(400, 'apps-file-invalid', 'The .cretli/apps.json file is invalid.', { errors: loaded.errors });
    },

    /** @param {any} apps @param {{ dir?: string }} [opts] */
    put(apps, opts) {
      const saved = /** @type {any} */ (saveAppsFile(resolveDir(opts), apps));
      if (!saved.ok) return fail(400, 'invalid-apps', 'The app definitions are invalid.', { errors: saved.errors });
      markChanged(resolveDir(opts));
      lastReports.delete(resolveDir(opts));
      broadcast({ type: 'appsChanged', reason: 'definitions' });
      return { ok: true, apps: saved.apps };
    },

    /** Appends one definition (suggestion or orphan acceptance). Writes the definition only. */
    add(rawApp, opts) {
      const dir = resolveDir(opts);
      const errors = [];
      const app = validateApp(rawApp, 'app', errors);
      if (!app) return fail(400, 'invalid-apps', 'The app definition is invalid.', { errors });
      const loaded = /** @type {any} */ (loadAppsFile(dir));
      if (!loaded.ok) return fail(400, 'apps-file-invalid', 'Fix or replace the invalid .cretli/apps.json first.', { errors: loaded.errors });
      return service.put([...loaded.apps, app], { dir });
    },

    /** Removes one definition; a running app has to be stopped first so no run loses its owner. */
    remove(appId, opts) {
      const dir = resolveDir(opts);
      const { apps, error } = loadApps(dir);
      if (error) return error;
      if (!apps.some((a) => a.id === appId)) return fail(404, 'app-not-found', `No app "${appId}" in .cretli/apps.json.`);
      if (startLocks.has(`${dir}:${appId}`) || dependencyStarts.has(`${dir}:${appId}`)) return fail(409, 'app-starting', `App "${appId}" is starting; stop it before removing it.`);
      if (runAlive(deps.state.get(dir, appId).runId)) return fail(409, 'app-running', `Stop app "${appId}" before removing it.`);
      const result = service.put(apps.filter((a) => a.id !== appId), { dir });
      if (result.ok) deps.state.remove(dir, appId);
      return result;
    },

    /** @param {{ refresh?: boolean, dir?: string }} [opts] */
    async status(opts = {}) {
      const dir = resolveDir(opts);
      viewers.set(dir, now());
      const last = lastReports.get(dir);
      if (opts.refresh || !last || last.revision !== revisionOf(dir) || now() - last.at > STATUS_MAX_AGE_MS) {
        await refresh();
        // A shared pass may predate a start or omit a newly requested workspace.
        while (!lastReports.has(dir) || lastReports.get(dir).revision !== revisionOf(dir)) await refresh();
      }
      return { ok: true, ...(lastReports.get(dir)?.report || { workspace: dir, valid: true, apps: [], orphans: [], errors: [] }) };
    },

    /** @param {{ dir?: string }} [opts] */
    suggestions(opts) {
      const dir = resolveDir(opts);
      const loaded = /** @type {any} */ (loadAppsFile(dir));
      return { ok: true, suggestions: buildSuggestions(dir, loaded.ok ? loaded.apps : []) };
    },

    /** Reserve finite trial resources so a preview cannot borrow a run being cleaned up. */
    reserveScenarioApps(ids, { dir, runId }) {
      const keys = ids.map(id => `${dirKey(dir)}:${id}`);
      if (keys.some(key => scenarioReservations.has(key) || startLocks.has(key))) return fail(409, 'scenario-busy', 'An app is already being acquired.');
      keys.forEach(key => scenarioReservations.set(key, runId));
      markChanged(dir);
      return { ok: true };
    },
    releaseScenarioApps(ids, { dir, runId }) {
      for (const id of ids) {
        const key = `${dirKey(dir)}:${id}`;
        if (scenarioReservations.get(key) === runId) { scenarioReservations.delete(key); markChanged(dir); }
      }
    },

    /** @returns {Promise<Record<string, any>>} */
    async start(appId, opts) {
      const dir = resolveDir(opts);
      // Take the per-app lock before the first await so concurrent starts cannot both pass the checks.
      const lockKey = `${dir}:${appId}`;
      if (scenarioReservations.has(lockKey) && scenarioReservations.get(lockKey) !== opts?.scenarioRunId) return fail(409, 'scenario-busy', 'The app is reserved for a finite trial.');
      if (startLocks.has(lockKey)) return fail(409, 'app-starting', `App "${appId}" is starting.`);
      startLocks.add(lockKey);
      try {
        return await startLocked(appId, dir, opts);
      } catch (error) {
        return fail(error.status || 503, error.code || 'start-failed', String(error.message || error));
      } finally {
        startLocks.delete(lockKey);
      }
    },

    /** @returns {Promise<Record<string, any>>} */
    async stop(appId, opts) {
      const dir = resolveDir(opts);
      const { apps, error } = loadApps(dir);
      if (error) return error;
      const app = apps.find((a) => a.id === appId);
      if (!app) return fail(404, 'app-not-found', `No app "${appId}" in .cretli/apps.json.`);
      if (app.start.external) return fail(409, 'app-external', `App "${app.id}" runs outside Cretli, so Cretli cannot stop it.`);
      const st = getAppState(dir, app.id);
      if (opts?.expectedRunId && st.runId !== opts.expectedRunId) return fail(409, 'app-run-changed', 'The app run changed before preview cleanup.');
      const dependencyStart = dependencyStarts.get(`${dir}:${app.id}`);
      if (dependencyStart) {
        dependencyStart.controller.abort();
        await dependencyStart.done;
        if (dependencyStart.cleanupResult?.ok === false) return fail(503, 'app-cleanup-timeout', 'The dependency did not exit in time.');
        return { ok: true, stoppedDependency: true };
      }
      // Only the run in this app's own mapping may be stopped; nothing else is looked up.
      if (!st.runId || !runAlive(st.runId)) {
        if (st.runId) deps.state.patch(dir, app.id, { runId: null, pid: null, status: 'stopped' });
        return fail(409, 'app-not-running', `App "${app.id}" has no active run started by Cretli.`);
      }
      const { runId, pid } = st;
      markChanged(dir);
      deps.state.patch(dir, app.id, { runId: null, pid: null, status: 'stopped', lastChangeAt: new Date(now()).toISOString() });
      if (opts?.waitForExit) {
        const deadline = now() + (deps.cleanupTimeoutMs || 3000);
        const stopped = await terminateOwnedRun(deps.taskRuns, runId, { timeoutMs: deps.cleanupTimeoutMs || 3000, now, sleep, isAlive });
        if (!stopped.ok) return fail(503, stopped.error, 'The owned task did not exit in time.', { runId, pid });
        for (;;) {
          let snapshot;
          try { snapshot = await awaitStartWork(deps.snapshot(), { deadline, now }); }
          catch { return fail(503, 'app-cleanup-timeout', 'The owned app ports could not be confirmed.', { runId, pid }); }
          if (snapshot.ok && !snapshot.listeners.some(listener => app.ports.some(port => port.port === listener.port))) break;
          if (now() >= deadline) return fail(503, 'app-cleanup-timeout', 'The owned app ports were not released in time.', { runId, pid });
          await sleep(25);
        }
      } else killTaskRun(deps.taskRuns, runId);
      broadcast({ type: 'appsChanged', reason: 'stopped', appId: app.id, workspace: dir });
      return { ok: true, runId, pid };
    },

    /**
     * Ends the process holding this app's ports, then starts the app. SIGTERM only: a process
     * that ignores it keeps the port and the takeover reports that instead of escalating.
     * `opts.pids` is what the user confirmed and must equal the listeners plus their ancestors exactly,
     * so a port that changed hands (or a changed parent chain) is refused.
     *
     * @param {string} appId
     * @param {{ dir?: string, pids?: number[] }} [opts]
     * @returns {Promise<Record<string, any>>}
     */
    takeover: (appId, opts) => mutateApp(appId, opts, takeoverLocked),

    /** @returns {Promise<Record<string, any>>} */
    restart: (appId, opts) => mutateApp(appId, opts, restartLocked),
  };
  return service;
}

export { belongsToProcessTree };
