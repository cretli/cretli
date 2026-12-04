import path from 'node:path';
import { ProjectStoreError } from '../projects/store.js';
import { createSshMatchService } from '../projects/ssh-match.js';
import { createSshConnectService } from '../projects/connect.js';
import { createServerAuditStore } from '../servers/audit-key-store.js';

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
 * }} deps
 */
export function registerProjectsRoutes(app, { store, ssh, connect, launchTask = null, auditFingerprints }) {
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

  /** @param {(req: any, res: any) => void} action */
  function handle(action) {
    return (req, res) => {
      try {
        action(req, res);
      } catch (err) {
        const known = err instanceof ProjectStoreError;
        const status = known ? err.status : 503;
        const body = { ok: false, error: known ? err.code : 'projectStorageUnavailable' };
        // Only the field path, never the rejected value: it may be a secret.
        if (known && err.field) body.field = err.field;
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

  app.get('/api/projects', handle((_req, res) => res.json({ projects: store.list() })));
  app.get('/api/projects/:id', handle((req, res) => {
    const project = store.get(req.params.id);
    if (!project) throw new ProjectStoreError('projectNotFound', 404);
    res.json({ project });
  }));
  app.post('/api/projects', handle((req, res) => res.status(201).json({ project: store.create(req.body) })));
  app.patch('/api/projects/:id', handle((req, res) => res.json({ project: store.update(req.params.id, req.body) })));
  app.delete('/api/projects/:id', handle((req, res) => {
    store.remove(req.params.id);
    res.json({ ok: true });
  }));
}
