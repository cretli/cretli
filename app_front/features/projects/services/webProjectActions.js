import { t } from '../../../i18n/index.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../../app/appShell/spaNavigationBridge.js';
import { readCurrentWorkspaceScope } from '../../tasks/state/workspaceScope.js';

const defaults = { request: cretliApiFetch, scope: readCurrentWorkspaceScope, navigate: navigateSpa,
  openBrowser: async (...args) => (await import('../../browser/index.js')).openWebPreviewUrl(...args),
  runTask: async label => (await import('../../tasks/index.js')).runTaskByLabel(label),
  now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), timeoutMs: 120_000 };

const headers = { 'Content-Type': 'application/json' };

export function onWebPreviewReleased(panel, event) {
  const leaseId = event.detail?.leaseId;
  if (panel.webPending) panel.webPending = Object.fromEntries(Object.entries(panel.webPending).filter(([, id]) => id !== leaseId));
  panel.webLeases = Object.fromEntries(Object.entries(panel.webLeases).map(([id, leases]) => [id, leases.filter(value => value !== leaseId)]));
}

export async function openWebPreview(panel, mod, overrides = {}) {
  const deps = { ...defaults, ...overrides };
  const projectId = panel.draft?.id;
  if (!projectId || !mod?.web || panel.moduleBusy) return;
  if (deps.scope().workspaceFolder !== mod.repoFolder) {
    panel.webError = t('projects.modules.webTaskScope');
    return;
  }
  panel.moduleBusy = true;
  panel.webError = '';
  panel.webPending ||= {};
  const route = panel.webRoutes[mod.id] || mod.web.route || '/';
  const pendingKey = `${projectId}\0${mod.id}\0${mod.repoFolder}\0${route}`;
  let leaseId = panel.webPending[pendingKey] || '';
  let timedOut = false;
  try {
    if (leaseId) {
      const previous = await deps.request(`/api/web/previews/${encodeURIComponent(leaseId)}`);
      if (previous.status === 404) {
        panel.webLeases = { ...panel.webLeases, [mod.id]: (panel.webLeases[mod.id] || []).filter(id => id !== leaseId) };
        delete panel.webPending[pendingKey];
        leaseId = '';
      }
      else if (!previous.ok) throw new Error('status-failed');
    }
    let url = '';
    if (!leaseId) {
      const response = await deps.request(`/api/projects/${encodeURIComponent(projectId)}/modules/${encodeURIComponent(mod.id)}/web/previews`, {
        method: 'POST', headers, body: JSON.stringify({ route }),
      });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error || 'preview-failed');
      leaseId = body.leaseId;
      panel.webPending[pendingKey] = leaseId;
      panel.webLeases = { ...panel.webLeases, [mod.id]: [...(panel.webLeases[mod.id] || []), leaseId] };
    }
    let ready = false;
    for (const deadline = deps.now() + deps.timeoutMs; deps.now() < deadline;) {
      const statusResponse = await deps.request(`/api/web/previews/${encodeURIComponent(leaseId)}`);
      const status = await statusResponse.json();
      url = status.url;
      if (!statusResponse.ok || !status.ok) throw new Error(status.error || 'status-failed');
      if (status.ready) { ready = true; break; }
      if (status.services?.some(service => ['stopped', 'exited', 'failed', 'missing'].includes(service.status))) {
        throw new Error(status.services.filter(service => !service.ready).map(service => `${service.appId}: ${service.status}`).join(', '));
      }
      await deps.sleep(500);
    }
    if (!ready) { timedOut = true; throw new Error(t('projects.modules.webTimeout')); }
    await deps.navigate({ panel: 'browser' }, { explicit: true });
    await deps.openBrowser(url, leaseId);
    delete panel.webPending[pendingKey];
  } catch (error) {
    if (leaseId && !timedOut) {
      delete panel.webPending[pendingKey];
      await deps.request(`/api/web/previews/${encodeURIComponent(leaseId)}`, { method: 'DELETE' }).catch(() => {});
      panel.webLeases = { ...panel.webLeases, [mod.id]: (panel.webLeases[mod.id] || []).filter(id => id !== leaseId) };
    }
    panel.webError = `${t('projects.modules.webError')}: ${String(error?.message || error)}`;
  } finally { panel.moduleBusy = false; }
}

export async function releaseWebPreview(panel, mod) {
  const ids = panel.webLeases[mod.id] || [];
  const leaseId = ids.at(-1);
  if (!leaseId) return;
  try {
    const response = await cretliApiFetch(`/api/web/previews/${encodeURIComponent(leaseId)}`, { method: 'DELETE' });
    const body = await response.json();
    if (!response.ok || !body.ok) throw new Error(body.error || 'release-failed');
    panel.webLeases = { ...panel.webLeases, [mod.id]: ids.slice(0, -1) };
    onWebPreviewReleased(panel, { detail: { leaseId } });
    panel.webError = '';
  } catch (error) { panel.webError = `${t('projects.modules.webError')}: ${String(error?.message || error)}`; }
}

export async function runWebTask(panel, mod, kind, overrides = {}) {
  const deps = { ...defaults, ...overrides };
  const label = mod?.web?.tasks?.[kind];
  if (!label) return;
  if (kind === 'dev') return openWebPreview(panel, mod, overrides);
  const scope = deps.scope();
  if (scope.workspaceFolder !== mod.repoFolder) {
    panel.webError = t('projects.modules.webTaskScope');
    return;
  }
  await deps.navigate({ panel: 'tasks' }, { explicit: true });
  await deps.runTask(label);
}
