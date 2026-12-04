import { createOpsKeyService } from '../servers/ops-key.js';
import { createOperations } from '../servers/operations.js';
import { createOpsTransport } from '../servers/ops-transport.js';
import { publishServerOperation } from '../notifications/server-ops-producer.ts';
import path from 'node:path';
import fs from 'node:fs';
import { getSharedFindingsStore } from '../servers/findings-store.js';
import { grantsFromSnapshot, buildExpectedAccess, classifyGrant } from '../servers/access-grants.js';
import { evaluateRules } from '../servers/rules.js';
import { createSshKeyStore } from '../projects/ssh-keys.js';
import { loadSettings } from '../persist/settings.js';
import { ProjectStoreError } from '../projects/validate.js';
import { createServerAuditStore } from '../servers/audit-key-store.js';
import { createAuditKeyService } from '../servers/audit-key.js';
import { createInstallerService } from '../servers/installer.js';
import { createSnapshotStore } from '../servers/snapshot-store.js';
import { createServerCollector } from '../servers/collector.js';
import { createServerAgentAccessLog } from '../servers/agent-access-log.js';
import { samePath } from '../same-path.js';

/**
 * Server audit routes (stage 4b) under `/api/servers/*`: audit key, the
 * `serverAudit.fromAddresses` setting, installer packages, the manual
 * "Refresh" and stored snapshots.
 *
 * Must be registered after requireAuth (which also enforces mutation CSRF).
 * Widget and MCP-integration tokens are refused: in this stage only a signed-in
 * human may start an audit connection or create/rotate/delete the audit key.
 *
 * @param {import('express').Express} app
 * @param {{
 *   projectStore: ReturnType<typeof import('../projects/store.js').createProjectStore>,
 *   auditStore?: ReturnType<typeof createServerAuditStore>,
 *   auditKey?: ReturnType<typeof createAuditKeyService>,
 *   installer?: ReturnType<typeof createInstallerService>,
 *   snapshotStore?: ReturnType<typeof createSnapshotStore>,
 *   collector?: ReturnType<typeof createServerCollector>,
 *   opsKey?: ReturnType<typeof createOpsKeyService>,
 *   operations?: ReturnType<typeof createOperations>,
 *   agentAccessLog?: ReturnType<typeof createServerAgentAccessLog>,
 *   findingsStore?: ReturnType<typeof getSharedFindingsStore>,
 *   keyStore?: ReturnType<typeof createSshKeyStore>,
 * }} deps
 */
export function registerServersRoutes(app, deps) {
  const { projectStore } = deps;
  const dataDir = path.dirname(projectStore.file);
  const auditStore = deps.auditStore || createServerAuditStore({ dataDir });
  const auditKey = deps.auditKey || createAuditKeyService({ projectStore, auditStore, dataDir });
  const opsKey = deps.opsKey || createOpsKeyService({ projectStore, dataDir });
  const installer = deps.installer || createInstallerService({ projectStore, auditStore, auditKey, opsKey, dataDir });
  const snapshotStore = deps.snapshotStore || createSnapshotStore({ dataDir });
  const collector = deps.collector || createServerCollector({
    projectStore, auditKey, snapshotStore, dataDir,
    onJumpReady: (bastion, target) => installer.markJumpReady(bastion, target),
  });
  const findingsStore = deps.findingsStore || getSharedFindingsStore({ dataDir });
  const keyStore = deps.keyStore || createSshKeyStore({ dataDir });
  const agentAccessLog = deps.agentAccessLog || createServerAgentAccessLog({ dataDir });

  const operations = deps.operations || createOperations({ projectStore, snapshotStore, collector, opsKey, dataDir,
    execute: createOpsTransport({ projectStore, opsKey, auditKey, dataDir }), notify: publishServerOperation });

  app.use('/api/servers', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'sessionRequired' });
    next();
  });

  /** @param {unknown} err @param {any} res */
  function fail(err, res) {
    const known = err instanceof ProjectStoreError;
    const body = { ok: false, error: known ? err.code : 'serverAuditStorageUnavailable' };
    // Field paths only, never submitted values.
    if (known && err.field) body.field = err.field;
    res.status(known ? err.status : 503).json(body);
  }

  /** @param {(req: any, res: any) => any} action */
  function handle(action) {
    return (req, res) => {
      Promise.resolve().then(() => action(req, res)).catch((err) => fail(err, res));
    };
  }

  /** @param {any} req */
  const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

  function hosts() {
    return projectStore.list().flatMap((project) => (project.environments || []).flatMap((env) =>
      (env.hosts || []).map((host) => ({ ...host, projectId: project.id, projectName: project.name }))));
  }

  function requireHost(hostId) {
    const host = hosts().find((h) => h.id === hostId);
    if (!host) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    return host;
  }

  function requireSecretTransport(req) {
    const address = req.socket?.remoteAddress || '';
    if (!req.socket?.encrypted && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) throw new ProjectStoreError('ops-https-required', 403);
  }
  app.get('/api/servers/hosts/:hostId/operations', handle((req, res) => res.json({ operations: operations.store.list().filter((op) => op.hostId === req.params.hostId) })));
  app.get('/api/servers/ops/key', handle((_req, res) => res.json({ key: opsKey.current() })));
  app.post('/api/servers/ops/key', handle(async (req, res) => {
    try { requireSecretTransport(req); res.json({ key: await opsKey.generate(body(req).passphrase, body(req).rotate === true) }); }
    finally { if (req.body) req.body.passphrase = ''; }
  }));
  app.post('/api/servers/operations', handle(async (req, res) => {
    const input = body(req);
    res.json({ operation: await operations.propose({ hostId: input.hostId, verb: input.verb, arg: input.arg || '', requestedBy: 'human' }) });
  }));
  app.get('/api/servers/operations/:id', handle(async (req, res) => res.json({ operation: await operations.reconcile(req.params.id) })));
  app.post('/api/servers/operations/:id/preview', handle(async (req, res) => res.json(await operations.preview(req.params.id))));
  app.post('/api/servers/operations/:id/approve', handle(async (req, res) => {
    try { requireSecretTransport(req); res.json({ operation: await operations.approve(req.params.id, body(req)) }); }
    finally { if (req.body) req.body.passphrase = ''; }
  }));

  // Names come exclusively from the snapshot store, never from request input.
  function readRecord(hostId, entry) {
    if (!entry) return null;
    try { return JSON.parse(fs.readFileSync(path.join(snapshotStore.root, hostId, entry.name), 'utf8')); }
    catch { throw new ProjectStoreError('serverSnapshotStorageUnavailable', 503); }
  }

  function oldestRecord(hostId) {
    return readRecord(hostId, snapshotStore.list(hostId).at(-1));
  }

  function lastRecords(hostId) {
    const entries = snapshotStore.list(hostId);
    return { current: readRecord(hostId, entries[0]), previous: readRecord(hostId, entries[1]) };
  }

  function changes(before, after, field = '') {
    if (JSON.stringify(before) === JSON.stringify(after)) return [];
    if (before && after && !Array.isArray(before) && !Array.isArray(after)
      && typeof before === 'object' && typeof after === 'object') {
      return [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .flatMap((key) => changes(before[key], after[key], field ? `${field}.${key}` : key));
    }
    return [{ field, before: before ?? null, after: after ?? null }];
  }

  app.get('/api/servers/security', handle((req, res) => {
    const all = hosts();
    const selected = req.query.projectId ? all.filter((h) => h.projectId === req.query.projectId) : all;
    res.json({ hosts: selected.map((host) => {
      const counts = { critical: 0, high: 0, medium: 0, info: 0 };
      for (const finding of findingsStore.listByHost(host.id)) {
        if (finding.state === 'open' && Object.hasOwn(counts, finding.severity)) counts[finding.severity] += 1;
      }
      return { ...host, counts, lastAudit: snapshotStore.latest(host.id)?.at || null };
    }) });
  }));
  app.get('/api/servers/hosts/:hostId/security', handle((req, res) => {
    const host = requireHost(req.params.hostId);
    const records = lastRecords(host.id);
    const inventory = new Set(keyStore.list().map((key) => key.fingerprint));
    const expected = findingsStore.expectedAccess(host.id) || buildExpectedAccess({ baseline: grantsFromSnapshot(oldestRecord(host.id)) });
    const grants = grantsFromSnapshot(records.current).map((grant) => ({
      ...grant, known: inventory.has(grant.fingerprint), ...classifyGrant(grant, expected),
    }));
    res.json({ findings: findingsStore.listByHost(host.id), grants,
      comparison: { beforeAt: records.previous?.at || null, afterAt: records.current?.at || null,
        changes: records.previous ? changes(records.previous.snapshot, records.current?.snapshot) : [] } });
  }));
  app.post('/api/servers/hosts/:hostId/findings/:findingId/acknowledge', handle((req, res) => {
    const host = requireHost(req.params.hostId);
    const note = body(req).note;
    if (typeof note !== 'string' || !note.trim() || note.length > 2000) {
      throw new ProjectStoreError('serverFindingNoteInvalid', 400, 'note');
    }
    if (!findingsStore.listByHost(host.id).some((f) => f.id === req.params.findingId)) {
      throw new ProjectStoreError('serverFindingUnknown', 404, 'findingId');
    }
    res.json({ finding: findingsStore.acknowledge(req.params.findingId, note.trim()) });
  }));

  app.get('/api/servers/audit', handle((_req, res) => {
    res.json({ settings: installer.settings(), key: auditKey.status(), serverAudit: { enabled: loadSettings()?.serverAudit?.enabled === true } });
  }));
  app.put('/api/servers/audit/settings', handle((req, res) => {
    res.json({ settings: installer.setSettings(body(req)) });
  }));
  app.post('/api/servers/audit/key', handle(async (_req, res) => {
    await auditKey.ensure();
    res.json({ key: auditKey.status() });
  }));
  app.post('/api/servers/audit/key/rotate', handle(async (_req, res) => {
    res.json({ key: await auditKey.rotate() });
  }));
  app.post('/api/servers/audit/key/retire', handle((req, res) => {
    const b = body(req);
    res.json({ key: auditKey.retire({ fingerprint: b.fingerprint, confirmInstalled: b.confirmInstalled }) });
  }));
  app.get('/api/servers/hosts/:hostId/audit-packages', handle((req, res) => {
    res.json(installer.status(req.params.hostId));
  }));
  app.post('/api/servers/hosts/:hostId/audit-packages', handle((req, res) => {
    res.json(installer.generate(req.params.hostId, { withOps: body(req).withOps === true }));
  }));
  app.post('/api/servers/hosts/:hostId/refresh', handle(async (req, res) => {
    const hostId = req.params.hostId;
    const result = await collector.collect(hostId, { caller: 'manual' });
    if (result.result === 'ok') {
      const records = lastRecords(hostId);
      if (records.current) {
        findingsStore.recordBaseline(hostId, oldestRecord(hostId));
        const opsFindings = findingsStore.listByHost(hostId).filter((finding) => finding.ruleId.startsWith('ops-') && finding.ruleId !== 'ops-own-installation' && finding.state !== 'resolved');
        findingsStore.applyFindings(hostId, [...opsFindings, ...evaluateRules(records.previous, records.current, {
          hostId, expectedAccess: findingsStore.expectedAccess(hostId), keyInventory: keyStore.list(), instanceId: projectStore.ensureInstanceId?.(),
          snapshotHistory: snapshotStore.list(hostId).slice(2).reverse().map((entry) => readRecord(hostId, entry)),
        })]);
      }
    }
    if (result.result !== 'ok') {
      const candidates = evaluateRules(null, null, { hostId, collectorHistory: [{ result: result.result, hop: result.hop }] });
      if (candidates.length) findingsStore.applyFindings(hostId, [...findingsStore.listByHost(hostId).filter((finding) => finding.state !== 'resolved'), ...candidates]);
    }
    res.json(result);
  }));
  app.get('/api/servers/hosts/:hostId/snapshots', handle((req, res) => {
    const hostId = req.params.hostId;
    const exists = projectStore.list().some((p) => (p.environments || []).some((e) => (e.hosts || []).some((h) => h.id === hostId)));
    if (!exists) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    res.json({ records: snapshotStore.list(hostId), latest: snapshotStore.latest(hostId) });
  }));
  app.get('/api/servers/hosts/:hostId/agent-access', handle((req, res) => {
    const hostId = req.params.hostId;
    const folder = String(req.query.workspaceFolder || '');
    const permitted = projectStore.list().some((p) => (p.workspaceFolders || []).some((entry) => samePath(entry, folder))
      && (p.environments || []).some((env) => ['audit', 'audit+logs'].includes(env.agentRead) && (env.hosts || []).some((host) => host.id === hostId)));
    if (!permitted) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    res.json({ entries: agentAccessLog.list(hostId, 100) });
  }));

  return { auditStore, auditKey, installer, snapshotStore, collector, agentAccessLog, findingsStore, operations, opsKey };
}
