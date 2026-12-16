import path from 'node:path';
import { ProjectStoreError } from '../projects/store.js';
import { createSshMatchService } from '../projects/ssh-match.js';
import { createSshConnectService } from '../projects/connect.js';
import { createServerAuditStore } from '../servers/audit-key-store.js';
import { createProjectWorkspaceService } from '../projects/project-workspace-service.js';
import { createProjectModuleService } from '../projects/module-service.js';
import { isWorkspaceWriteRefusal, workspaceWriteRefusalResponse } from '../projects/workspace-write-guard.js';
import { getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';

/**
 * A live login session that is neither an agent session nor a Browser preview session.
 * @param {any} req
 * @returns {boolean}
 */
function isHumanOwnerSessionRequest(req) {
  return isBrowserOwnerSessionActive(getSessionIdFromRequest(req) || '');
}

/**
 * CRUD for the global project registry (`data/projects.json`).
 * Must be registered after requireAuth (which also enforces mutation CSRF).
 * Widget and MCP-integration tokens are refused: the full record carries
 * access history and notes that only the signed-in user should edit.
 *
 * SSH key routes (stage 2) live under `/api/projects/ssh/*` and
 * `/api/projects/hosts/:hostId/*`. The key test is a human-only action: it has
 * no MCP tool and needs the same signed-in session.
 *
 * @param {import('express').Express} app
 * @param {{
 *   store: ReturnType<typeof import('../projects/store.js').createProjectStore>,
 *   ssh?: ReturnType<typeof createSshMatchService>,
 *   connect?: ReturnType<typeof createSshConnectService>,
 *   launchTask?: ReturnType<typeof import('../apps/task-launcher.js').createTaskLauncher> | null,
 *   auditFingerprints?: () => string[],
 *   pairs?: ReturnType<typeof createProjectWorkspaceService>,
 *   modules?: ReturnType<typeof createProjectModuleService>,
 *   isHumanSession?: (req: import('express').Request) => boolean,
 * }} deps
 */
export function registerProjectsRoutes(app, { store, ssh, connect, launchTask = null, auditFingerprints, pairs, modules, isHumanSession = isHumanOwnerSessionRequest }) {
  // Project <-> registry row pairing (unified project model, v2); legacy mode is plain store access.
  const pairService = pairs || createProjectWorkspaceService({ store });
  const moduleService = modules || createProjectModuleService({ store });
  /** @type {ReturnType<typeof createSshMatchService> | null} */
  let sshService = ssh || null;
  const sshDeps = () => {
    if (!sshService) sshService = createSshMatchService({ projectStore: store, dataDir: path.dirname(store.file) });
    return sshService;
  };
  /** @type {ReturnType<typeof createSshConnectService> | null} */
  let connectService = connect || null;
  const connectDeps = () => {
    if (!connectService) connectService = createSshConnectService({ projectStore: store, dataDir: path.dirname(store.file), launchTask });
    return connectService;
  };

  /** Fingerprints of the audit key (stage 4b), shown as `role: audit` in the inventory. */
  const auditFps = auditFingerprints || (() => {
    const { key } = createServerAuditStore({ dataDir: path.dirname(store.file) }).read();
    return [key.current, ...key.previous].filter(Boolean).map((k) => /** @type {any} */ (k).fingerprint);
  });
  /** @param {any[]} keys */
  function withRoles(keys) {
    let audit = new Set();
    try { audit = new Set(auditFps()); } catch { /* An unreadable audit state only loses the role badge. */ }
    return keys.map((k) => (audit.has(k.fingerprint) ? { ...k, role: 'audit' } : k));
  }

  app.use('/api/projects', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'sessionRequired' });
    next();
  });

  // Folder role (repo/context): only a genuine signed-in human session. MCP and widget
  // tokens are refused above; agent sessions and Browser preview (self-login) sessions,
  // which an agent can drive, are refused here. This is the only caller that passes the
  // human actor to the registry write point.
  app.post('/api/projects/workspace-folders/role', (req, res, next) => {
    if (!isHumanSession(req)) return res.status(403).json({ ok: false, error: 'sessionRequired' });
    next();
  }, handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(pairService.setFolderRole({ workspaceId: body.workspaceId, folder: body.folder, role: body.role }));
  }));

  /** @param {(req: any, res: any) => void} action */
  function handle(action) {
    return (req, res) => {
      try {
        action(req, res);
      } catch (err) {
        const known = err instanceof ProjectStoreError;
        const status = known ? err.status : 503;
        /** @type {Record<string, unknown>} */
        const body = { ok: false, error: known ? err.code : 'projectStorageUnavailable' };
        // Only the field path, never the rejected value: it may be a secret.
        if (known && err.field) body.field = err.field;
        // Registry write guard refusals (403/409) carry ids and paths, never secrets.
        if (isWorkspaceWriteRefusal(err)) Object.assign(body, workspaceWriteRefusalResponse(err).body);
        res.status(status).json(body);
      }
    };
  }

  /** @param {(req: any, res: any) => Promise<void>} action */
  function handleAsync(action) {
    return (req, res) => {
      Promise.resolve().then(() => action(req, res)).catch((err) => handle(() => { throw err; })(req, res));
    };
  }

  app.get('/api/projects/ssh/keys', handle((_req, res) => {
    const service = sshDeps();
    res.json({ instance: service.inventory.instance, keys: withRoles(service.inventory.keyStore.list()) });
  }));
  app.post('/api/projects/ssh/keys/refresh', handleAsync(async (_req, res) => {
    const out = await sshDeps().inventory.refresh();
    res.json({ ...out, keys: withRoles(out.keys) });
  }));
  app.patch('/api/projects/ssh/keys/:fingerprint', handle((req, res) => {
    const service = sshDeps();
    res.json({ key: service.inventory.keyStore.updateLocation(service.inventory.instance, req.params.fingerprint, req.body) });
  }));
  app.get('/api/projects/hosts/:hostId/key-candidates', handleAsync(async (req, res) => {
    res.json(await sshDeps().candidates(req.params.hostId));
  }));
  app.post('/api/projects/hosts/:hostId/key-test', handleAsync(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(await sshDeps().testMatch({
      hostId: req.params.hostId, keyFingerprint: body.keyFingerprint, bastionKeyFingerprint: body.bastionKeyFingerprint,
    }));
  }));
  app.post('/api/projects/hosts/:hostId/host-key/confirm', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(sshDeps().confirmHostKey({ hostId: req.params.hostId, hop: body.hop, fingerprint: body.fingerprint }));
  }));
  app.patch('/api/projects/hosts/:hostId/egress-address', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json({ host: store.setEgressAddress(req.params.hostId, body.egressAddress) });
  }));
  app.patch('/api/projects/environments/:environmentId/agent-ops', handle((req, res) => {
    const input = req.body && typeof req.body === 'object' ? req.body : {};
    res.json({ environment: store.setEnvironmentAgentOps(req.params.environmentId, input.agentOps, input.confirmProduction === true) });
  }));
  app.patch('/api/projects/environments/:environmentId/agent-read', handle((req, res) => {
    const input = req.body && typeof req.body === 'object' ? req.body : {};
    res.json({ environment: store.setEnvironmentAgentRead(req.params.environmentId, input.agentRead) });
  }));
  app.post('/api/projects/ssh/config/refresh', handleAsync(async (_req, res) => {
    res.json(await connectDeps().status());
  }));
  app.post('/api/projects/ssh/connect', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(connectDeps().connect({ alias: body.alias, workspaceFolder: body.workspaceFolder, workspaceFile: body.workspaceFile }));
  }));

  app.get('/api/projects/:id/modules', handle((req, res) => {
    res.json(moduleService.getModules(req.params.id));
  }));
  app.put('/api/projects/:id/modules', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const manifestInput = body.manifest !== undefined ? body.manifest : body;
    res.json(moduleService.saveManifest(req.params.id, manifestInput));
  }));
  app.post('/api/projects/:id/modules/discover', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(moduleService.discover(req.params.id, { limits: body.limits }));
  }));
  app.post('/api/projects/:id/modules/candidates/accept', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const moduleInput = body.module !== undefined ? body.module : body;
    res.status(201).json(moduleService.acceptCandidate(req.params.id, moduleInput, { setAsDefault: body.setAsDefault === true }));
  }));
  app.post('/api/projects/:id/modules/candidates/dismiss', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(moduleService.dismissCandidate(req.params.id, body));
  }));
  app.post('/api/projects/:id/modules/candidates/restore', handle((req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    res.json(moduleService.restoreCandidate(req.params.id, body.key));
  }));

  app.get('/api/projects', handle((_req, res) => res.json({ projects: pairService.list(), workspaceModel: pairService.isV2() ? 'v2' : '' })));
  app.get('/api/projects/:id', handle((req, res) => res.json({ project: pairService.get(req.params.id) })));
  app.post('/api/projects', handle((req, res) => res.status(201).json({ project: pairService.create(req.body) })));
  app.patch('/api/projects/:id', handle((req, res) => res.json({ project: pairService.update(req.params.id, req.body) })));
  app.delete('/api/projects/:id', handle((req, res) => {
    pairService.remove(req.params.id);
    res.json({ ok: true });
  }));
}
