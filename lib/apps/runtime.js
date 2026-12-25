/**
 * Process-wide wiring of the apps service and its periodic monitor job. The
 * routes configure the runtime once; the shared periodic runner (registered in
 * lib/delegation-runtime-boot.js) picks the job up and ticks it.
 */

import fs from 'node:fs';
import { createAppsService } from './service.js';
import { createAppsStateStore } from './state-store.js';
import { createListenerSnapshotter, resolveMonitorIntervalMs } from './monitor.js';
import { createTaskLauncher } from './task-launcher.js';
import { listChatListUpdateClients, sendChatListClientMessage } from '../chat-list-updates.js';
import { publishNotification } from '../notifications/notification-store.ts';
import { canAcceptNewRun } from '../update-gate.js';

/** @type {ReturnType<typeof createAppsService> | null} */
let service = null;

/** @type {() => Array<{ dir: string, workspaceFile?: string }>} */
let listAutoStartProjects = () => [];

/** @type {Set<(appId: string, workspaceDir: string) => void>} */
const appStopListeners = new Set();

/**
 * Subscribes to "app stopped or exited" events (used to close the app's port exposures).
 * App ids are unique only within one project, so the listener also gets the app's folder.
 * @param {(appId: string, workspaceDir: string) => void} listener
 * @returns {() => void} unsubscribe
 */
export function onAppStopped(listener) {
  appStopListeners.add(listener);
  return () => appStopListeners.delete(listener);
}

/** Broadcasts to the WebSocket clients and fans stop events out to subscribers. */
function broadcastAndNotify(event) {
  broadcastAppsEvent(event);
  if (event?.appId && (event.reason === 'stopped' || event.reason === 'exited')) {
    for (const listener of appStopListeners) {
      try { listener(event.appId, event.workspace); } catch { /* A failing subscriber must not break app control. */ }
    }
  }
}

/** Pushes `{ type: 'appsChanged' }` frames over the global chat-list WebSocket channel. */
export function broadcastAppsEvent(event) {
  const message = JSON.stringify(event);
  for (const [ws] of listChatListUpdateClients()) sendChatListClientMessage(ws, message);
}

/**
 * @param {Parameters<typeof createTaskLauncher>[0] & {
 *   getWorkspaceDir: () => string,
 *   loadTasksForWorkspace?: (input: any) => any,
 *   listAutoStartProjects?: () => Array<{ dir: string, workspaceFile?: string }>,
 * }} ctx
 * @param {Partial<Parameters<typeof createAppsService>[0]>} [overrides]
 */
export function configureAppsRuntime(ctx, overrides = {}) {
  listAutoStartProjects = ctx.listAutoStartProjects || (() => []);
  service = createAppsService({
    getWorkspaceDir: ctx.getWorkspaceDir,
    taskRuns: ctx.taskRuns,
    launchTask: createTaskLauncher(ctx),
    loadTasksForWorkspace: ctx.loadTasksForWorkspace,
    snapshot: createListenerSnapshotter(),
    state: createAppsStateStore(),
    broadcast: broadcastAndNotify,
    notify: (payload) => publishNotification(payload),
    ...overrides,
  });
  return service;
}

export function getAppsService() {
  return service;
}

/**
 * @param {{ intervalMs?: number, getService?: () => { refresh: () => Promise<unknown>, monitorTick?: () => Promise<unknown> } | null }} [options]
 * Periodic job for lib/periodic-job-runner.js: one listener snapshot (one `ss`) per tick.
 */
export function createAppsMonitorJob(options = {}) {
  const getService = options.getService || getAppsService;
  return {
    id: 'apps_monitor',
    label: 'Workspace apps port monitor',
    settingKey: 'CRETLI_APPS_MONITOR_INTERVAL_MS',
    intervalMs: options.intervalMs || resolveMonitorIntervalMs(),
    runOnStart: false,
    jitterMs: 1000,
    isEnabled: () => Boolean(getService()),
    run: async () => {
      const svc = /** @type {any} */ (getService());
      await (svc?.monitorTick || svc?.refresh)?.();
      return null;
    },
  };
}

/** @param {string} dir */
function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * Schedules one detached boot pass over the autoStart apps of every enabled project, one app at
 * a time. A project that cannot be read is logged and skipped.
 */
export function createAppsAutoStartJob(options = {}) {
  const getService = options.getService || getAppsService;
  const accept = options.canAcceptNewRun || canAcceptNewRun;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now || Date.now;
  const log = options.log || (() => {});
  let scheduled = false;
  const waitForGate = async () => {
    const deadline = now() + (options.maxWaitMs ?? 10 * 60 * 1000);
    while (!accept() && now() < deadline) await sleep(Math.min(options.pollMs ?? 5000, deadline - now()));
    if (!accept()) {
      log('apps-auto-start-gate-timeout', {});
      return false;
    }
    return true;
  };
  /**
   * Starts one app in its own project; the run belongs to that project, not to the selected one.
   * @param {any} service @param {string} appId @param {{ dir: string, workspaceFile?: string }} project
   */
  async function startApp(service, appId, { dir, workspaceFile = '' }) {
    try {
      const status = await service.status({ dir });
      const current = status.apps?.find((item) => item.id === appId);
      if (current?.status === 'running') return;
      const result = await service.start(appId, { dir, scope: { workspaceFile, cwd: dir } });
      if (result.ok) return;
      const skipped = ['port-in-use', 'app-starting', 'app-already-running'].includes(result.error);
      log(skipped ? 'apps-auto-start-skipped' : 'apps-auto-start-failed', { appId, dir, error: result.error || 'start-failed' });
    } catch (err) {
      log('apps-auto-start-failed', { appId, dir, error: String(err?.message || err) });
    }
  }
  /** Definitions of one project; an unreadable project is logged and yields none. */
  function readApps(service, dir) {
    const skip = (error, extra = {}) => { log('apps-auto-start-project-skipped', { dir, error, ...extra }); return []; };
    try {
      if (!isDirectory(dir)) return skip('folder-missing');
      const listed = service.list({ dir });
      if (listed.ok === false) return skip(listed.error || 'apps-file-invalid', { errors: listed.errors });
      if (listed.exists === false) return skip('apps-file-missing');
      return listed.apps || [];
    } catch (err) {
      return skip(String(err?.message || err));
    }
  }
  async function runQueue() {
    const service = getService();
    if (!service) return;
    for (const project of (options.listProjects || listAutoStartProjects)()) {
      for (const app of readApps(service, project.dir)) {
        if (!app.autoStart || app.start.external) continue;
        if (!await waitForGate()) return;
        await startApp(service, app.id, project);
      }
    }
  }
  return {
    id: 'apps_auto_start', label: 'Start autoStart apps on boot', intervalMs: options.intervalMs || 60_000, runOnStart: true, jitterMs: 0,
    isEnabled: () => Boolean(getService()),
    run: () => {
      if (scheduled) return null;
      scheduled = true;
      setImmediate(() => { runQueue().catch((err) => log('apps-auto-start-failed', { error: String(err?.message || err) })); });
      return null;
    },
  };
}

/**
 * Queues the one-shot autoStart pass. Called by the boot sequence only on its success path
 * (after runtime-ready), so it never runs while the runtime is degraded.
 */
export function startAppsAutoStart(options = {}) {
  return createAppsAutoStartJob(options).run();
}
