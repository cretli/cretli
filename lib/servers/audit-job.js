/** Daily server audit worker. */
import fs from 'node:fs';
import { ProjectStoreError } from '../projects/validate.js';
import { createSshKeyStore } from '../projects/ssh-keys.js';
import { createOpsStore } from './ops-store.js';
import { evaluateOpsHistory } from './rules-ops.js';
import { getProjectStore } from '../projects/service.js';
import { createAuditKeyService } from './audit-key.js';
import { createServerCollector } from './collector.js';
import { getSharedFindingsStore } from './findings-store.js';
import { evaluateRules } from './rules.js';
import { createSnapshotStore } from './snapshot-store.js';
import { loadSettings } from '../persist/settings.js';
import { publishServerAuditFindings } from '../notifications/server-audit-producer.ts';
import { resolveDataPath } from '../runtime-paths.js';

export const SERVER_AUDIT_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function createServerAuditJob(deps = {}) {
  const dataDir = deps.dataDir || resolveDataPath();
  const projectStore = deps.projectStore || getProjectStore(dataDir);
  const snapshotStore = deps.snapshotStore || createSnapshotStore({ dataDir });
  const findingsStore = deps.findingsStore || getSharedFindingsStore({ dataDir });
  const collector = deps.collector || createServerCollector({ projectStore, snapshotStore, dataDir, auditKey: createAuditKeyService({ projectStore, dataDir }), limiter: deps.limiter });
  const keys = deps.keys || createSshKeyStore({ dataDir });
  const operations = deps.operations || createOpsStore({ dataDir });
  const notify = deps.notify || publishServerAuditFindings;
  const now = deps.now || (() => new Date());
  const attempted = new Map();
  const errors = new Map();
  function preserveActiveFindings(hostId, findings) {
    const active = findingsStore.listByHost?.(hostId) || [];
    const merged = new Map();
    for (const finding of active) {
      if (finding?.state === 'resolved' || typeof finding?.key !== 'string') continue;
      merged.set(finding.key, finding);
    }
    for (const finding of findings) {
      if (finding && typeof finding.key === 'string') merged.set(finding.key, finding);
    }
    return [...merged.values()];
  }
  async function run() {
    if (deps.shouldSkipAutomaticWork?.()) return { hosts: 0 };
    const hosts = (projectStore.list() || []).flatMap((p) => (p.environments || []).flatMap((e) => e.hosts || []));
    for (const host of hosts) {
      if (deps.shouldSkipAutomaticWork?.()) break;
      const currentTime = now();
      const runtime = findingsStore.runtimeState?.(host.id) || {};
      if (runtime.lastAttemptAt && currentTime.getTime() - Date.parse(runtime.lastAttemptAt) < DAY_MS) continue;
      const last = snapshotStore.latest(host.id);
      if (last && currentTime.getTime() - Date.parse(last.at) < DAY_MS) continue;
      if (attempted.get(host.id) && currentTime.getTime() - attempted.get(host.id) < DAY_MS) continue;
      attempted.set(host.id, currentTime.getTime());
      runtime.lastAttemptAt = currentTime.toISOString();
      findingsStore.updateRuntimeState?.(host.id, runtime);
      let result;
      try { result = await collector.collect(host.id, { caller: 'schedule' }); } catch { result = { result: 'error' }; }
      if (['jump-needs-audit-key', 'host-key-changed', 'jump-target-not-permitted', 'target-auth-denied'].includes(result?.result)) {
        const finding = evaluateRules(null, null, { hostId: host.id, collectorHistory: [{ at: currentTime.toISOString(), result: result.result }], now: currentTime });
        const applied = findingsStore.applyFindings(host.id, preserveActiveFindings(host.id, finding), currentTime);
        await notify(applied);
        errors.set(host.id, 0); runtime.consecutiveFailures = 0; findingsStore.updateRuntimeState?.(host.id, runtime);
      } else if (['timeout', 'error'].includes(result?.result)) {
        const n = (runtime.consecutiveFailures || errors.get(host.id) || 0) + 1; errors.set(host.id, n); runtime.consecutiveFailures = n; findingsStore.updateRuntimeState?.(host.id, runtime);
        if (n >= 3) {
          const history = Array.from({ length: 3 }, () => ({ at: currentTime.toISOString(), result: 'error' }));
          const finding = evaluateRules(null, null, { hostId: host.id, collectorHistory: history, now: currentTime });
          const applied = findingsStore.applyFindings(host.id, preserveActiveFindings(host.id, finding), currentTime);
          await notify(applied);
        }

      } else if (result?.result === 'ok') {
        errors.set(host.id, 0); runtime.consecutiveFailures = 0; findingsStore.updateRuntimeState?.(host.id, runtime);
        const names = snapshotStore.list(host.id);
        const readRecord = (entry) => {
          if (!entry) return null;
          try { return JSON.parse((deps.readFileSync || fs.readFileSync)(`${snapshotStore.root}/${host.id}/${entry.name}`, 'utf8')); } catch { throw new ProjectStoreError('serverSnapshotStorageUnavailable', 503); }
        };
        const current = readRecord(names[0]);
        if (!current) continue;
        const previous = readRecord(names[1]);
        const snapshotHistory = names.slice(2).reverse().map(readRecord).filter(Boolean);
        const inventory = keys.list();
        if (current) findingsStore.recordBaseline?.(host.id, readRecord(names.at(-1)));
        const evaluated = evaluateRules(previous, current, { hostId: host.id, expectedAccess: findingsStore.expectedAccess(host.id), snapshotHistory,
          keyInventory: inventory, instanceId: projectStore.ensureInstanceId?.(), now: currentTime });
        // Preserve operations findings until a successful history read evaluates them.
        const opsFindings = (findingsStore.listByHost?.(host.id) || []).filter((f) => f.ruleId.startsWith('ops-') && f.ruleId !== 'ops-own-installation' && f.state !== 'resolved');
        const applied = findingsStore.applyFindings(host.id, [...evaluated, ...opsFindings], currentTime);
        if (current?.snapshot?.ops?.installed) {
          const history = await collector.runVerb(host.id, 'ops-history', [String(Math.floor((Date.parse(runtime.lastOpsReadAt || '') || 0) / 1000))], { caller: 'schedule' });
          let parsed = null;
          // A malformed history is treated like an unreadable one: keep the active ops findings.
          if (history.result === 'ok') { try { parsed = JSON.parse(history.stdout); } catch { parsed = null; } }
          if (parsed && typeof parsed === 'object') {
            const alerts = await evaluateOpsHistory({ hostId: host.id, instanceId: projectStore.ensureInstanceId(), snapshot: current.snapshot,
              history: Array.isArray(parsed) ? parsed : parsed.operations || [], operations: operations.list(), inventory });
            const entries = Array.isArray(parsed) ? parsed : parsed.operations || [];
            const ids = new Set(entries.map((entry) => entry.operationId));
            const untouched = opsFindings.filter((finding) => !ids.has(finding.details?.operationId));
            await notify(findingsStore.applyFindings(host.id, [...untouched, ...alerts], currentTime, 'ops'));
            runtime.lastOpsReadAt = currentTime.toISOString(); findingsStore.updateRuntimeState?.(host.id, runtime);
          }
        }
        await notify(applied);
      }
    }
    return { hosts: hosts.length };
  }
  return { id: 'server_audit_daily', label: 'Daily server audit', settingKey: 'serverAudit', intervalMs: SERVER_AUDIT_INTERVAL_MS, runOnStart: true, jitterMs: 60 * 60 * 1000,
    isEnabled: () => getServerAuditSettings((deps.readSettings || loadSettings)()).enabled && !deps.shouldSkipAutomaticWork?.(), run };
}

export function getServerAuditSettings(settings = {}) { return { enabled: settings?.serverAudit?.enabled === true }; }
