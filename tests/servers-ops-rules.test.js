import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { layout } from './projects-ssh-helpers.js';
import { createOpsKeyService } from '../lib/servers/ops-key.js';
import { evaluateOpsHistory } from '../lib/servers/rules-ops.js';
import { evaluateRules } from '../lib/servers/rules.js';
import { createFindingsStore } from '../lib/servers/findings-store.js';
import { serverOpsNotification, publishServerOperation } from '../lib/notifications/server-ops-producer.ts';

test('ops rules verify real signatures, fresh fingerprints, parameter binding, rotation clock skew and foreign instances', { skip: Boolean(spawnSync('ssh-keygen', ['-l', '-f', '/dev/null']).error) }, async () => {
  const dirs = layout(); const instanceId = '0123456789abcdef'; const hostId = 'web';
  try {
    const key = createOpsKeyService({ projectStore: { ensureInstanceId: () => instanceId }, ...dirs });
    const record = await key.generate('test-only-strong-passphrase');
    const operation = { id: 'op', instanceId, hostId, verb: 'restart', arg: 'nginx.service', expiresAt: '2026-11-30T00:00:00Z' };
    operation.approval = await key.sign(operation, 'test-only-strong-passphrase');
    const entry = { operationId: 'op', instanceId, verb: 'restart', arg: 'nginx.service', startedAt: '2026-11-29T10:00:00Z', state: 'done' };
    const args = { hostId, instanceId, snapshot: { ops: { managedKeyFingerprints: [record.fingerprint] } }, history: [entry], operations: [operation], inventory: [] };
    const critical = async (overrides) => (await evaluateOpsHistory({ ...args, ...overrides })).filter((f) => f.severity === 'critical').length;
    assert.equal(await critical({}), 0);
    assert.equal(await critical({ operations: [] }), 1);
    assert.equal(await critical({ operations: [{ ...operation, approval: { signature: 'broken' } }] }), 1);
    assert.equal(await critical({ history: [{ ...entry, arg: 'other.service' }] }), 1);
    assert.equal(await critical({ snapshot: { ops: { managedKeyFingerprints: [] } } }), 1);
    assert.equal(await critical({ snapshot: { ops: { managedKeyFingerprints: [] } }, inventory: [{ role: 'ops', retiredFingerprints: [{ fingerprint: record.fingerprint, retiredAt: '2026-11-29T09:56:00Z' }] }] }), 0);
    assert.equal(await critical({ snapshot: { ops: { managedKeyFingerprints: [] } }, inventory: [{ role: 'ops', retiredFingerprints: [{ fingerprint: record.fingerprint, retiredAt: '2026-11-29T09:54:00Z' }] }] }), 1);
    const foreign = await evaluateOpsHistory({ ...args, history: [{ ...entry, instanceId: 'other' }], operations: [] });
    assert.ok(foreign.every((f) => f.severity === 'info')); assert.ok(foreign.some((f) => f.ruleId === 'ops-other-instance'));
  } finally { dirs.cleanup(); }
});
test('own managed ops account is informational while an unrelated key remains critical; episodes reopen', () => {
  const dirs = layout();
  try {
    const current = { users: [{ name: 'cretli-ops', uid: 998, interactiveShell: true, privilegedGroups: [] }],
      authorizedKeys: { accounts: [{ user: 'cretli-ops', files: [{ status: 'ok', keys: [{ fingerprint: 'fp', comment: 'cretli-ops-managed:instance', options: {} }] }] }] } };
    const initial = { users: [], authorizedKeys: { accounts: [] } };
    const context = { hostId: 'web', instanceId: 'instance', keyInventory: [{ role: 'ops', fingerprint: 'fp' }] };
    const result = { findings: evaluateRules(initial, current, context) };
    assert.ok(result.findings.some((f) => f.ruleId === 'ops-own-installation')); assert.ok(!result.findings.some((f) => ['high', 'critical'].includes(f.severity)));
    const restricted = structuredClone(current);
    restricted.authorizedKeys.accounts[0].files[0].keys[0].options = { restrict: true, command: '/usr/local/bin/cretli-ops', from: '192.0.2.1' };
    assert.ok(evaluateRules(restricted, current, context).some((finding) => finding.ruleId === 'grant-restriction-lost'), 'managed marker cannot hide lost restrictions');
    current.authorizedKeys.accounts[0].files[0].keys.push({ fingerprint: 'attacker', comment: '', options: {} });
    const bad = { findings: evaluateRules(initial, current, context) };
    assert.ok(bad.findings.some((f) => f.ruleId === 'grant-unknown-key'));
    const store = createFindingsStore(dirs); const first = store.applyFindings('web', bad.findings, '2026-11-29T00:00:00Z');
    assert.equal(store.applyFindings('web', bad.findings, '2026-11-29T01:00:00Z').opened.length, 0);
    store.applyFindings('web', [], '2026-11-29T02:00:00Z');
    const reopened = store.applyFindings('web', bad.findings, '2026-11-29T03:00:00Z'); assert.notEqual(first.opened[0].episodeId, reopened.reopened[0].episodeId);
  } finally { dirs.cleanup(); }
});
test('operation notification producer distinguishes proposals, failures and reboot results', async () => {
  const op = { id: 'op', hostId: 'web', verb: 'restart', arg: 'nginx.service', state: 'pending', requestedBy: 'chat:abc' };
  const proposal = serverOpsNotification(op); assert.equal(proposal.severity, 'info'); assert.match(proposal.actionUrl, /serverOperation=op/);
  assert.equal(serverOpsNotification({ ...op, state: 'failed' }).severity, 'warning');
  assert.equal(serverOpsNotification({ ...op, state: 'done', result: { rebootRequired: true } }).severity, 'warning');
  assert.equal(await publishServerOperation({ ...op, requestedBy: 'human' }), null);
  const dirs = layout();
  try {
    const options = { storePath: path.join(dirs.dataDir, 'notifications.db'), broadcast: false };
    assert.equal((await publishServerOperation(op, options)).created, true);
    assert.equal((await publishServerOperation(op, options)).created, false);
    assert.equal((await publishServerOperation({ ...op, state: 'failed' }, options)).created, true);
  } finally { dirs.cleanup(); }
});
