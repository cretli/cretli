import { getProjectStore } from '../projects/service.js';
import { createSnapshotStore } from './snapshot-store.js';
import { createAuditKeyService } from './audit-key.js';
import { createServerCollector } from './collector.js';
import { createOperations } from './operations.js';
import { publishServerOperation } from '../notifications/server-ops-producer.ts';

/** Recovery uses the audit key only and never replays a write. */
export function createOpsReconcileJob(deps = {}) {
  const projectStore = deps.projectStore || getProjectStore(deps.dataDir);
  const snapshotStore = deps.snapshotStore || createSnapshotStore({ dataDir: deps.dataDir });
  const collector = deps.collector || createServerCollector({ projectStore, snapshotStore, dataDir: deps.dataDir,
    auditKey: createAuditKeyService({ projectStore, dataDir: deps.dataDir }) });
  const operations = deps.operations || createOperations({ projectStore, snapshotStore, collector, dataDir: deps.dataDir, notify: publishServerOperation });
  const isEnabled = () => !deps.shouldSkipAutomaticWork?.();
  return { id: 'server_ops_reconcile', label: 'Server operation recovery', intervalMs: 60_000, runOnStart: true, isEnabled,
    async run() {
      let reconciled = 0;
      if (!isEnabled()) return { reconciled };
      for (const op of operations.store.list()) {
        if (!isEnabled()) break;
        if (!['unknown', 'running'].includes(op.state)) continue;
        try { await operations.reconcile(op.id); reconciled++; }
        catch { /* Keep uncertain records for the next bounded audit attempt. */ }
      }
      return { reconciled };
    },
  };
}
