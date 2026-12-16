/** Finite mixed-project trials. All Apps acquired here are released before returning. */
import path from 'node:path';
import { awaitStartWork } from '../apps/run-lifecycle.js';
import { randomUUID } from 'node:crypto';
import { normalizeModuleManifest, assertManifestRepoBounds, resolveSafeModulePath } from './modules.js';
import { validateEsp32Release, preflightEsp32Release } from '../esp32-ota/dry-run.js';

const fail = (status, error) => ({ ok: false, status, error });
const ready = app => app?.status === 'running' && (app.ports || []).every(port => port.listening
  && port.ownedBy === 'app' && !port.warnings?.includes('unexpected-listener') && (!port.health || port.health.ok));

/** @param {{ modules: any, apps: any, now?: () => number, sleep?: (ms: number) => Promise<void>, timeoutMs?: number }} deps */
export function createProjectScenarioService({ modules, apps, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), timeoutMs = 30_000 }) {
  const active = new Set();
  /** @param {string} projectId @param {string} scenarioId @param {{ signal?: AbortSignal }} [options] */
  async function run(projectId, scenarioId, { signal } = {}) {
    const context = modules.getModules(projectId);
    const manifest = normalizeModuleManifest(context.manifest);
    assertManifestRepoBounds(manifest, context.repoFolders);
    const scenario = manifest.scenarios?.find(row => row.id === scenarioId);
    if (!scenario) return fail(404, 'scenario-not-found');
    const steps = scenario.steps.map(step => {
      const module = manifest.modules.find(row => row.id === step.moduleId);
      const profile = module.runProfiles.find(row => row.id === step.profileId);
      const root = path.resolve(module.repoFolder);
      resolveSafeModulePath(root, '.', { mustExist: true });
      const selectedPath = resolveSafeModulePath(root, module.relativePath, { mustExist: true }).resolvedPath;
      if (profile.operation === 'esp32-dry-run') {
        const firmwarePath = resolveSafeModulePath(root, `firmware/esp32/${profile.firmwareProject}`, { mustExist: true }).resolvedPath;
        if (selectedPath !== firmwarePath) throw Object.assign(new Error('firmware-module-mismatch'), { code: 'firmware-module-mismatch', status: 400 });
      }
      return { ...step, module, profile, root };
    });
    // Lock every repository before the first await; overlap fails without side effects.
    const roots = [...new Set(steps.map(step => step.root))];
    if (roots.some(root => active.has(root))) return fail(409, 'scenario-busy');
    roots.forEach(root => active.add(root));
    const runId = randomUUID();
    const owned = [], results = [], cleanup = [], reservations = [];
    let failure;
    const check = () => { if (signal?.aborted) throw fail(499, 'scenario-cancelled'); };
    try {
      // Reject unsafe release layouts before starting any local process.
      for (const step of steps.filter(step => step.profile.operation === 'esp32-dry-run')) {
        const result = preflightEsp32Release({ workspace: step.root, project: step.profile.firmwareProject });
        if (!result.ok) { results.push({ id: step.id, moduleId: step.moduleId, ...result }); throw result; }
      }
      // Resolve all Apps before starting anything; commands in profiles are never executed here.
      for (const step of steps.filter(step => step.profile.operation === 'app')) {
        if (step.module.capabilities.includes('firmware')) throw fail(400, 'firmware-simulation-required');
        const definitions = apps.list({ dir: step.root });
        const app = definitions.apps?.find(app => app.id === step.profile.appId);
        if (!definitions.ok || !app) throw fail(404, 'app-not-found');
        if (app.exposure !== 'local' || app.start.external || app.ports?.some(port => !['127.0.0.1', '::1', 'localhost'].includes(port.bind))) throw fail(400, 'scenario-local-app-required');
      }
      for (const dir of roots) {
        const ids = [...new Set(steps.filter(step => step.root === dir && step.profile.operation === 'app').map(step => step.profile.appId))];
        if (!ids.length) continue;
        if (!apps.reserveScenarioApps || !apps.releaseScenarioApps) throw fail(503, 'scenario-reservations-unavailable');
        const reserved = apps.reserveScenarioApps(ids, { dir, runId });
        if (!reserved.ok) throw reserved;
        reservations.push({ ids, dir });
      }
      for (const step of steps) {
        check();
        if (step.profile.operation === 'esp32-dry-run') {
          const result = validateEsp32Release({ workspace: step.root, project: step.profile.firmwareProject });
          results.push({ id: step.id, moduleId: step.moduleId, ...result });
          if (!result.ok) throw result;
          continue;
        }
        const dir = step.root, id = step.profile.appId;
        const deadline = now() + timeoutMs;
        const report = await awaitStartWork(apps.status({ dir, refresh: true }), { signal, deadline, now });
        const app = report.apps?.find(row => row.id === id);
        if (!report.ok || !app) throw fail(503, 'app-unavailable');
        if (app.ports?.some(port => port.ownedBy === 'foreign' || port.warnings?.includes('unexpected-listener'))) throw fail(409, 'port-in-use');
        let expected = app.runId;
        if (app.status !== 'running') {
          const started = await apps.start(id, { dir, scenarioRunId: runId, signal, timeoutMs: Math.max(0, deadline - now()) });
          if (!started.ok) throw started;
          if (!started.runId) throw fail(503, 'app-run-id-required');
          expected = started.runId;
          owned.push({ dir, id, runId: expected });
        }
        if (!expected) throw fail(409, 'app-run-id-required');
        for (;;) {
          check();
          if (now() >= deadline) throw fail(504, 'scenario-readiness-timeout');
          const state = await awaitStartWork(apps.status({ dir, refresh: true }), { signal, deadline, now });
          const current = state.apps?.find(row => row.id === id);
          if (current?.runId !== expected || ['failed', 'exited', 'stopped'].includes(current?.status)) throw fail(409, 'app-run-changed');
          if (ready(current)) break;
          if (now() >= deadline) throw fail(504, 'scenario-readiness-timeout');
          await sleep(50);
        }
        results.push({ id: step.id, moduleId: step.moduleId, ok: true, appId: id, runId: expected, ready: true, reused: !owned.some(row => row.dir === dir && row.id === id) });
      }
      // Portless readiness is start-only; every captured run must still be healthy at completion.
      for (const result of results.filter(result => result.appId)) {
        const step = steps.find(step => step.id === result.id);
        const report = await awaitStartWork(apps.status({ dir: step.root, refresh: true }), { signal, deadline: now() + timeoutMs, now });
        const current = report.apps?.find(app => app.id === result.appId);
        if (current?.runId !== result.runId || !ready(current)) throw fail(409, 'scenario-app-unhealthy');
      }
      check();
    } catch (error) {
      failure = { status: error.status || 503, error: error.error || error.code || 'scenario-failed' };
    } finally {
      for (const resource of owned.reverse()) {
        try {
          const result = await apps.stop(resource.id, { dir: resource.dir, expectedRunId: resource.runId, waitForExit: true });
          cleanup.push({ appId: resource.id, runId: resource.runId, ok: Boolean(result.ok), ...(result.error ? { error: result.error } : {}) });
          if (!result.ok && !['app-run-changed', 'app-not-running'].includes(result.error)) failure ||= fail(503, 'scenario-cleanup-failed');
        } catch { cleanup.push({ appId: resource.id, runId: resource.runId, ok: false, error: 'stop-failed' }); failure ||= fail(503, 'scenario-cleanup-failed'); }
      }
      for (const reservation of reservations) apps.releaseScenarioApps(reservation.ids, { dir: reservation.dir, runId });
      roots.forEach(root => active.delete(root));
    }
    return { ok: !failure, ...failure, runId, projectId, workspaceId: context.workspaceId, scenarioId,
      mode: 'dry-run', steps: results, blockedSteps: steps.filter(step => !results.some(result => result.id === step.id)).map(step => step.id), cleanup };
  }
  return { run };
}
