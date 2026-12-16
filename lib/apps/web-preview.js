/** Shared Web preview leases over the workspace Apps runtime. */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

function previewUrl(app, route) {
  const port = app?.ports?.find((entry) => entry.role === 'http');
  if (!port) return null;
  const host = port.bind === '::1' ? '[::1]' : (port.bind === 'localhost' ? 'localhost' : '127.0.0.1');
  return `http://${host}:${port.port}${route}`;
}

/**
 * @param {{ apps?: any, now?: () => number, leaseTtlMs?: number,
 * isOwnerActive?: (owner: string) => boolean, isTabActive?: (binding: any, owner: string) => boolean,
 * protectedApps?: (dir: string) => string[], setIntervalFn?: typeof setInterval, clearIntervalFn?: typeof clearInterval }} [options]
 */
export function createWebPreviewService({ apps, now = Date.now, leaseTtlMs = 5 * 60_000,
  isOwnerActive = () => true, isTabActive = () => true, protectedApps = () => [],
  setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  const leases = new Map();
  const owned = new Map();
  const queues = new Map();
  let timer;

  // Serialize the entire transaction, including rollback, across overlapping app roles.
  function transact(dir, operation) {
    const previous = queues.get(dir) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    queues.set(dir, pending);
    return pending.finally(() => { if (queues.get(dir) === pending) queues.delete(dir); });
  }

  const keyOf = (dir, id) => `${dir}\0${id}`;
  const referenced = (dir, id) => [...leases.values()].some(lease => lease.dir === dir && lease.appIds.includes(id));
  const isReady = app => Boolean(app && app.status === 'running' && (app.ports || []).every(port =>
    port.listening && port.ownedBy !== 'foreign' && !port.warnings?.includes('unexpected-listener') && (!port.health || port.health.ok)));

  function protectedIds(dir) {
    const definitions = apps.list({ dir });
    return new Set([...protectedApps(dir), ...(definitions.apps || []).filter(app => app.ports?.some(port => port.role === 'api')).map(app => app.id)]);
  }

  async function stopOwned(dir, id) {
    const key = keyOf(dir, id);
    const run = owned.get(key);
    if (!run || referenced(dir, id) || protectedIds(dir).has(id)) return false;
    // Apps checks expectedRunId against its live mapping immediately before stopping.
    const result = await apps.stop(id, { dir, expectedRunId: run.runId });
    if (result.ok || ['app-run-changed', 'app-not-running'].includes(result.error)) owned.delete(key);
    return Boolean(result.ok);
  }

  async function ensureApp(dir, id, frontend = false) {
    const report = await apps.status({ dir, refresh: true });
    const current = report.apps?.find(app => app.id === id);
    if (!current) return fail(404, 'app-not-found', { appId: id });
    if (current.scenarioReserved) return fail(409, 'scenario-busy', { appId: id });
    if (current.ports?.some(port => port.ownedBy === 'foreign' || port.warnings?.includes('unexpected-listener'))) return fail(409, 'port-in-use', { appId: id });
    if (current.status === 'running') return { ok: true, reused: true };
    if (current.external) return fail(503, 'app-unavailable', { appId: id });
    const started = await apps.start(id, { dir });
    if (!started.ok && started.error !== 'app-already-running') return { ...started, appId: id };
    if (started.ok && started.runId) owned.set(keyOf(dir, id), { dir, id, runId: started.runId, frontend });
    return { ok: true };
  }

  function getLease(id, owner) {
    const lease = leases.get(id);
    return lease && lease.owner === owner && lease.expiresAt > now() && isOwnerActive(owner) ? lease : null;
  }

  function startTimer() {
    if (!timer) {
      timer = setIntervalFn(() => { void sweep().catch(() => {}); }, Math.min(30_000, leaseTtlMs));
      timer?.unref?.();
    }
  }

  function stopTimerIfIdle() {
    if (!leases.size && !owned.size && timer) { clearIntervalFn(timer); timer = null; }
  }

  async function advance(lease) {
    if (lease.frontendStarted) return { ok: true };
    const report = await apps.status({ dir: lease.dir, refresh: true });
    const dependencies = lease.appIds.filter(id => id !== lease.frontendAppId);
    if (!dependencies.every(id => isReady(report.apps?.find(app => app.id === id)))) return { ok: true };
    const result = await ensureApp(lease.dir, lease.frontendAppId, true);
    if (result.ok) lease.frontendStarted = true;
    return result;
  }

  async function acquire({ dir, moduleId, web, owner, route }) {
    if (!owner || !isOwnerActive(owner)) return fail(403, 'session-required');
    const workspace = path.resolve(dir);
    const selectedRoute = route === undefined || route === '' ? web.route : route;
    if (typeof selectedRoute !== 'string' || !selectedRoute.startsWith('/') || selectedRoute.startsWith('//') || /[?#\\\s]/.test(selectedRoute) || selectedRoute.length > 512) return fail(400, 'invalid-route');
    return transact(workspace, async () => {
      const definitions = apps.list({ dir: workspace });
      if (!definitions.ok) return definitions;
      const ids = [...new Set([web.apiAppId, ...(web.serviceAppIds || []), web.frontendAppId].filter(Boolean))];
      if (ids.some(id => !definitions.apps.some(app => app.id === id))) return fail(404, 'app-not-found');
      const frontend = definitions.apps.find(app => app.id === web.frontendAppId);
      if (web.tasks?.dev && frontend.start?.taskLabel !== web.tasks.dev) return fail(400, 'dev-task-mismatch');
      const url = previewUrl(frontend, selectedRoute);
      if (!url) return fail(400, 'frontend-http-port-required');
      const id = randomUUID();
      const lease = { id, owner, dir: workspace, moduleId, appIds: ids, frontendAppId: web.frontendAppId,
        route: selectedRoute, url, expiresAt: now() + leaseTtlMs, frontendStarted: false };
      leases.set(id, lease);
      startTimer();
      const before = new Set(owned.keys());
      try {
        for (const appId of ids.filter(appId => appId !== web.frontendAppId)) {
          const result = await ensureApp(workspace, appId);
          if (!result.ok) throw result;
        }
        const result = await advance(lease);
        if (!result.ok) throw result;
        for (const [key, run] of owned) if (run.dir === workspace && !run.frontend) owned.delete(key);
        return { ok: true, leaseId: id, url, appIds: ids };
      } catch (error) {
        leases.delete(id);
        for (const [key, run] of [...owned].reverse()) {
          if (run.dir === workspace && !before.has(key)) {
            if (run.id === web.apiAppId) owned.delete(key);
            else { run.cleanup = true; await stopOwned(workspace, run.id); }
          }
        }
        stopTimerIfIdle();
        if (error?.ok === false) return error;
        throw error;
      }
    });
  }

  async function status(leaseId, owner) {
    const lease = getLease(leaseId, owner);
    if (!lease) return fail(404, 'preview-not-found');
    return transact(lease.dir, async () => {
      if (getLease(leaseId, owner) !== lease || (lease.binding && !isTabActive(lease.binding, owner))) return fail(404, 'preview-not-found');
      lease.expiresAt = now() + leaseTtlMs;
      const advanced = await advance(lease);
      if (!advanced.ok) return advanced;
      const report = await apps.status({ dir: lease.dir, refresh: true });
      const services = lease.appIds.map(id => {
        const app = report.apps?.find(entry => entry.id === id);
        return { appId: id, status: id === lease.frontendAppId && !lease.frontendStarted ? 'pending' : (app?.status || 'missing'), ready: isReady(app), ports: app?.ports || [], errors: app?.errors || [] };
      });
      return { ok: true, leaseId, url: lease.url, route: lease.route, ready: services.every(service => service.ready), services };
    });
  }

  async function bind(leaseId, owner, binding) {
    const lease = getLease(leaseId, owner);
    if (!lease) return fail(404, 'preview-not-found');
    return transact(lease.dir, () => {
      if (getLease(leaseId, owner) !== lease) return fail(404, 'preview-not-found');
      if (!binding?.sessionId || !binding?.tabId || !isTabActive(binding, owner)) return fail(404, 'browser-tab-unavailable');
      if (lease.binding && (lease.binding.sessionId !== binding.sessionId || lease.binding.tabId !== binding.tabId)) return fail(409, 'preview-already-bound');
      lease.binding = { sessionId: binding.sessionId, tabId: binding.tabId };
      lease.expiresAt = now() + leaseTtlMs;
      return { ok: true };
    });
  }

  async function release(leaseId, owner) {
    const lease = leases.get(leaseId);
    if (!lease || lease.owner !== owner) return fail(404, 'preview-not-found');
    return transact(lease.dir, async () => {
      leases.delete(leaseId);
      const stopped = await stopOwned(lease.dir, lease.frontendAppId);
      stopTimerIfIdle();
      return { ok: true, stopped };
    });
  }

  async function sweep() {
    for (const dir of new Set([...leases.values(), ...owned.values()].map(item => item.dir))) {
      await transact(dir, async () => {
        for (const [id, lease] of leases) {
          if (lease.dir === dir && (lease.expiresAt <= now() || !isOwnerActive(lease.owner) || (lease.binding && !isTabActive(lease.binding, lease.owner)))) leases.delete(id);
        }
        for (const run of [...owned.values()]) if (run.dir === dir && (run.frontend || run.cleanup)) await stopOwned(dir, run.id);
        stopTimerIfIdle();
      });
    }
  }

  return { acquire, status, release, bind, sweep, dispose: () => { if (timer) clearIntervalFn(timer); timer = null; } };
}
