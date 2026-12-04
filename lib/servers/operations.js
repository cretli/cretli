import { randomUUID } from 'node:crypto';
import { ProjectStoreError } from '../projects/validate.js';
import { createOpsStore } from './ops-store.js';
import { verifyApproval } from './ops-key.js';

// Route, MCP and reconciliation services share the per-host execution lock.
const activeByStore = new Map();
const fail = (code, status = 409) => { throw new ProjectStoreError(code, status); };
export function createOperations({ projectStore, snapshotStore, collector, opsKey = undefined, execute = undefined, dataDir, now = () => new Date(), notify = async (_operation) => null, verify = verifyApproval }) {
  const store = createOpsStore({ dataDir, now });
  if (!activeByStore.has(store.file)) activeByStore.set(store.file, new Set());
  const active = activeByStore.get(store.file);
  function row(hostId) {
    for (const project of projectStore.list()) for (const env of project.environments || []) {
      const host = (env.hosts || []).find((h) => h.id === hostId);
      if (host) return { host, env, project };
    }
    return fail('forbidden', 403);
  }
  function allowed(hostId, verb, arg, agent) {
    const item = row(hostId); const snapshot = snapshotStore.latest(hostId)?.snapshot;
    if (agent && item.env.agentOps !== 'propose') fail('forbidden', 403);
    if (!snapshot?.ops?.installed || !['restart', 'security-upgrade'].includes(verb)) fail('forbidden', 403);
    if (verb === 'restart' ? !snapshot.ops.restartUnits.includes(arg) : Boolean(arg)) fail('forbidden', 403);
    return item;
  }
  function patch(id, values) { return store.update((rows) => { const op = rows.find((o) => o.id === id); if (!op) fail('operation-unknown', 404); Object.assign(op, values); return op; }); }
  function get(id) { return store.get(id) || fail('operation-unknown', 404); }
  return { store, get,
    async propose({ hostId, verb, arg = '', requestedBy = 'human', harness = undefined, model = undefined }) {
      allowed(hostId, verb, arg, requestedBy !== 'human');
      const createdAt = now().toISOString();
      const op = { id: randomUUID(), instanceId: projectStore.ensureInstanceId(), hostId, verb, arg, requestedBy, harness, model,
        createdAt, expiresAt: new Date(now().getTime() + 15 * 60_000).toISOString(), state: 'pending' };
      store.update((rows) => rows.push(op)); await notify(op); return op;
    },
    async preview(id) {
      const op = get(id);
      if (!['pending', 'unknown', 'running'].includes(op.state)) return { operation: op };
      const result = await collector.collect(op.hostId, { caller: 'manual' });
      if (result.result !== 'ok') fail(result.result);
      allowed(op.hostId, op.verb, op.arg, op.requestedBy !== 'human');
      patch(id, { previewedAt: now().toISOString() });
      const item = row(op.hostId);
      return { operation: op, host: item.host.alias, environment: item.env.label, snapshot: snapshotStore.latest(op.hostId) };
    },
    async approve(id, input) {
      let op = get(id);
      const retry = ['unknown', 'running'].includes(op.state);
      if (op.state !== 'pending' && !retry) fail('operation-state');
      if (now().getTime() >= Date.parse(op.expiresAt)) {
        if (retry) fail('operation-expired');
        return patch(id, { state: 'expired' });
      }
      if (['hostId', 'verb', 'arg', 'expiresAt'].some((key) => input[key] !== op[key])) fail('operation-changed');
      if (!op.previewedAt || now().getTime() - Date.parse(op.previewedAt) > 5 * 60_000) fail('operation-preview-required');
      allowed(op.hostId, op.verb, op.arg, op.requestedBy !== 'human');
      if (active.has(op.hostId)) {
        if (retry) fail('busy');
        return patch(id, { state: 'rejected', reason: 'busy' });
      }
      active.add(op.hostId);
      try {
        if (retry) {
          // Read history first; only a human can resend the same id after a fresh preview and password.
          op = await this.reconcile(id, true);
          if (!['unknown', 'running'].includes(op.state)) return op;
        }
        const approval = await opsKey.sign(op, input.passphrase);
        op = { ...op, approval };
        if (!(await verify(op, [opsKey.current().fingerprint]))) fail('ops-approval-invalid');
        if (now().getTime() >= Date.parse(op.expiresAt)) {
          if (retry) fail('operation-expired');
          return patch(id, { state: 'expired' });
        }
        patch(id, { state: 'approved', approval, reason: null }); patch(id, { state: 'running' });
        const result = await execute(op, input.passphrase);
        const updated = patch(id, result); await notify(updated); return updated;
      } catch (error) {
        if (get(id).state === 'running') patch(id, { state: 'unknown', reason: error.code || 'connection-lost' });
        throw error;
      } finally { input.passphrase = ''; active.delete(op.hostId); }
    },
    async reconcile(id, duringApproval = false) {
      const op = get(id);
      if (!['unknown', 'running'].includes(op.state) || (!duringApproval && active.has(op.hostId))) return op;
      const history = await collector.runVerb(op.hostId, 'ops-history', ['0'], { caller: 'schedule' });
      if (history.result !== 'ok') return op;
      const parsed = JSON.parse(history.stdout);
      const entries = Array.isArray(parsed) ? parsed : (parsed.operations || []);
      const record = entries.find((entry) => entry.operationId === op.id && entry.instanceId === op.instanceId && entry.verb === op.verb && (entry.arg || '') === op.arg);
      if (!record || !['running', 'done', 'failed', 'timeout'].includes(record.state)) return op;
      const current = get(id);
      if (!['unknown', 'running'].includes(current.state) || (!duringApproval && active.has(op.hostId))
        || current.approval?.signedAt !== op.approval?.signedAt) return current;
      const lost = record.state === 'running' && record.unitActive === false && now().getTime() - Date.parse(record.startedAt) > 60_000;
      const values = { state: record.state, result: record, reason: lost ? 'probably-lost' : null };
      if (op.state === values.state && JSON.stringify(op.result) === JSON.stringify(record) && (op.reason || null) === values.reason) return op;
      const updated = patch(id, values); await notify(updated); return updated;
    },
  };
}
