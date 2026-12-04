import { createHash } from 'node:crypto';
import { verifyApproval, signatureFingerprint } from './ops-key.js';

export async function evaluateOpsHistory({ hostId, instanceId, snapshot, history, operations, inventory, verify = verifyApproval }) {
  const findings = [];
  for (const entry of history) {
    const detailKey = entry.operationId;
    findings.push({ ruleId: 'ops-executed', severity: 'info', detailKey, title: 'Server operation', details: entry });
    if (entry.instanceId !== instanceId) {
      findings.push({ ruleId: 'ops-other-instance', severity: 'info', detailKey, title: 'Operation from another Cretli instance', details: entry });
      continue;
    }
    const op = operations.find((row) => row.id === entry.operationId);
    const retired = inventory.filter((key) => key.role === 'ops').flatMap((key) => key.retiredFingerprints || [])
      .filter((key) => Number.isFinite(Date.parse(entry.startedAt)) && Date.parse(entry.startedAt) <= Date.parse(key.retiredAt) + 5 * 60_000)
      .map((key) => key.fingerprint);
    // Current trust comes only from this run's fresh root-owned snapshot.
    const trusted = [...(snapshot.ops?.managedKeyFingerprints || []), ...retired];
    if (!op || op.instanceId !== instanceId || op.hostId !== hostId || op.verb !== entry.verb || (op.arg || '') !== (entry.arg || '')
      || !signatureFingerprint(op.approval?.signature || '') || !(await verify(op, trusted))) {
      findings.push({ ruleId: 'ops-without-approval', severity: 'critical', detailKey, title: 'Server operation without valid approval', details: entry });
    }
  }
  return findings.map((finding) => {
    const key = `${finding.ruleId}:${finding.detailKey}`;
    return { ...finding, key, hostId, id: `sf_${createHash('sha256').update(`${hostId}:${key}`).digest('hex').slice(0, 24)}` };
  });
}
