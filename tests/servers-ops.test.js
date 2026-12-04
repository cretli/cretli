import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { layout, fakeKey } from './projects-ssh-helpers.js';
import { createOpsReconcileJob } from '../lib/servers/ops-job.js';
import { createOperations } from '../lib/servers/operations.js';
import { createOpsTransport } from '../lib/servers/ops-transport.js';
import { OPS_TIMEOUT_MS } from '../lib/servers/ops-runner.js';
import { parseSnapshot, snapshotValidator } from '../lib/servers/collector.js';

function setup() {
  const dirs = layout(); let clock = Date.parse('2026-11-29T00:00:00Z'); let starts = 0; let historyReads = 0; let signValid = true; const executions = [];
  const env = { label: 'Production', agentOps: 'propose', hosts: [{ id: 'web', alias: 'web', hostname: 'example.com', port: 22 }] };
  const projectStore = { ensureInstanceId: () => '0123456789abcdef', list: () => [{ environments: [env] }] };
  const snapshot = { ops: { installed: true, restartUnits: ['nginx.service'], managedKeyFingerprints: ['fp'] } };
  let response = { state: 'rejected', reason: 'busy' }; let history = [];
  const operations = createOperations({ dataDir: dirs.dataDir, projectStore, now: () => new Date(clock), snapshotStore: { latest: () => ({ at: new Date(clock).toISOString(), snapshot }) },
    collector: { collect: async () => ({ result: 'ok' }), runVerb: async () => { historyReads++; return { result: 'ok', stdout: JSON.stringify(history) }; } },
    opsKey: { current: () => ({ fingerprint: 'fp' }), sign: async () => ({ signature: 'test' }) }, verify: async () => signValid,
    execute: async (operation, password) => { starts++; executions.push({ id: operation.id, password }); if (response instanceof Error) throw response; return response; } });
  return { dirs, operations, env, executions, projectStore, snapshot, counts: () => ({ starts, historyReads }), setClock: (value) => { clock = value; }, setHistory: (value) => { history = value; }, setValid: (value) => { signValid = value; }, setResponse: (value) => { response = value; } };
}
const params = (op) => ({ hostId: op.hostId, verb: op.verb, arg: op.arg, expiresAt: op.expiresAt, passphrase: 'test-passphrase' });
test('operations bind approval, expire, refuse invalid signatures, reconcile unknown without re-execution', async () => {
  const s = setup();
  try {
    const propose = () => s.operations.propose({ hostId: 'web', verb: 'restart', arg: 'nginx.service', requestedBy: 'chat:abc' });
    const op = await propose(); assert.equal(op.state, 'pending'); assert.equal(s.counts().starts, 0);
    await s.operations.preview(op.id);
    await assert.rejects(s.operations.approve(op.id, { ...params(op), arg: 'other.service' }), { code: 'operation-changed', status: 409 }); assert.equal(s.counts().starts, 0);
    s.setValid(false); await assert.rejects(s.operations.approve(op.id, params(op)), { code: 'ops-approval-invalid' }); assert.equal(s.counts().starts, 0);
    s.setValid(true); assert.equal((await s.operations.approve(op.id, params(op))).reason, 'busy');
    const next = await propose(); await s.operations.preview(next.id); s.setResponse({ state: 'unknown' }); await s.operations.approve(next.id, params(next));
    s.setHistory([{ operationId: next.id, instanceId: next.instanceId, verb: next.verb, arg: next.arg, state: 'done' }]);
    assert.equal((await s.operations.reconcile(next.id)).state, 'done'); assert.equal(s.counts().starts, 2); assert.equal(s.counts().historyReads, 1);
    const expired = await propose(); s.setClock(Date.parse(expired.expiresAt)); assert.equal((await s.operations.approve(expired.id, params(expired))).state, 'expired'); assert.equal(s.counts().starts, 2);
    s.env.agentOps = 'off'; await assert.rejects(propose(), { code: 'forbidden' });
    s.env.agentOps = 'propose'; await assert.rejects(s.operations.propose({ hostId: 'web', verb: 'restart', arg: 'evil.service', requestedBy: 'chat:abc' }), { code: 'forbidden' });
    assert.equal(fs.statSync(s.operations.store.file).mode & 0o777, 0o600); assert.ok(!fs.readFileSync(s.operations.store.file, 'utf8').includes('test-passphrase'));
  } finally { s.dirs.cleanup(); }
});
test('transport config separates ops target and audit bastion, no agent or -n, strict hosts and 16 minute bound', async () => {
  const s = setup();
  try {
    s.env.hosts.push({ id: 'jump', alias: 'jump', hostname: 'jump.example.com', port: 22 }); s.env.hosts[0].jumpHostId = 'jump';
    const pub = fakeKey(5).publicKey; fs.writeFileSync(path.join(s.dirs.sshDir, 'cretli-known_hosts'), `example.com ${pub}\njump.example.com ${pub}\n`);
    const charged = []; let called = 0; let configPath;
    const execute = createOpsTransport({ projectStore: s.projectStore, opsKey: { assertEncrypted: async () => {}, identityFile: () => '/tmp/ops' }, auditKey: { identityFile: () => '/tmp/audit' }, ...s.dirs,
      checkVersion: async () => {}, limiter: { take: (items) => { charged.push(...items); return { ok: true }; } },
      runner: async (cmd, args, opts) => {
        called++; configPath = args[1]; assert.equal(cmd, 'ssh'); assert.ok(!args.includes('-n')); assert.equal(opts.input, 'test-passphrase\n'); assert.equal(opts.timeoutMs, OPS_TIMEOUT_MS);
        const config = fs.readFileSync(configPath, 'utf8'); const [jump, target] = config.split('\n\n');
        assert.match(jump, /IdentityFile \/tmp\/audit/); assert.match(jump, /BatchMode yes/);
        assert.match(target, /IdentityFile \/tmp\/ops/); assert.match(target, /BatchMode no/); assert.match(target, /IdentityAgent none/); assert.match(target, /StrictHostKeyChecking yes/); assert.match(target, /UserKnownHostsFile .*cretli-known_hosts/);
        return { code: 3, stdout: '{"state":"busy"}' };
      } });
    const result = await execute({ hostId: 'web', verb: 'restart', id: 'op', instanceId: 'instance', arg: 'nginx.service' }, 'test-passphrase');
    assert.equal(result.state, 'rejected'); assert.equal(called, 1); assert.equal(charged.length, 1); assert.equal(charged[0].hop, 'bastion'); assert.equal(fs.existsSync(configPath), false);
    fs.unlinkSync(path.join(s.dirs.sshDir, 'cretli-known_hosts'));
    await assert.rejects(execute({ hostId: 'web' }, 'test-passphrase'), { code: 'host-key-unknown' }); assert.equal(called, 1);
  } finally { s.dirs.cleanup(); }
});
test('collector accepts schema 1, 2, missing version and normalizes absent ops', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/servers/snapshot-debian12.json', import.meta.url)));
  for (const version of [1, 2, undefined]) {
    const result = parseSnapshot(JSON.stringify({ ...fixture, schemaVersion: version }), snapshotValidator());
    assert.equal(result.ok, true); assert.equal(result.snapshot.ops.installed, false);
  }
});

test('recovery job reconciles persisted unknown/running after restart, respects restore and never writes', async () => {
  const s = setup();
  try {
    const op = await s.operations.propose({ hostId: 'web', verb: 'restart', arg: 'nginx.service' });
    await s.operations.preview(op.id); s.setResponse({ state: 'unknown' });
    await s.operations.approve(op.id, params(op));
    s.setHistory([{ operationId: op.id, instanceId: op.instanceId, verb: op.verb, arg: op.arg, state: 'done' }]);
    let paused = true;
    const restarted = createOperations({ dataDir: s.dirs.dataDir, projectStore: s.projectStore, snapshotStore: { latest: () => ({ snapshot: s.snapshot }) },
      collector: { runVerb: async () => ({ result: 'ok', stdout: JSON.stringify([{ operationId: op.id, instanceId: op.instanceId, verb: op.verb, arg: op.arg, state: 'done' }]) }) } });
    const job = createOpsReconcileJob({ operations: restarted, projectStore: s.projectStore, collector: {}, shouldSkipAutomaticWork: () => paused });
    assert.equal(job.runOnStart, true); assert.equal(job.intervalMs, 60_000);
    assert.deepEqual(await job.run(), { reconciled: 0 });
    assert.equal(restarted.get(op.id).state, 'unknown');
    paused = false; assert.deepEqual(await job.run(), { reconciled: 1 });
    assert.equal(restarted.get(op.id).state, 'done');
    assert.equal(s.counts().starts, 1);
    s.operations.store.update((rows) => { rows[0].state = 'running'; });
    await job.run(); assert.equal(restarted.get(op.id).state, 'done');
    assert.equal(s.counts().starts, 1);
  } finally { s.dirs.cleanup(); }
});

test('human retry uses a fresh preview, a new password and the same id; terminal history prevents resend', async () => {
  const s = setup();
  try {
    const op = await s.operations.propose({ hostId: 'web', verb: 'restart', arg: 'nginx.service' });
    await s.operations.preview(op.id); s.setResponse({ state: 'unknown' }); await s.operations.approve(op.id, params(op));
    await s.operations.preview(op.id);
    s.setResponse({ state: 'done' });
    const input = { ...params(op), passphrase: 'new-test-passphrase' };
    assert.equal((await s.operations.approve(op.id, input)).state, 'done');
    assert.deepEqual(s.executions.map((e) => e.id), [op.id, op.id]);
    assert.equal(s.executions[1].password, 'new-test-passphrase'); assert.equal(input.passphrase, '');
    s.operations.store.update((rows) => { rows[0].state = 'unknown'; });
    s.setHistory([{ operationId: op.id, instanceId: op.instanceId, verb: op.verb, arg: op.arg, state: 'done' }]);
    await s.operations.preview(op.id);
    assert.equal((await s.operations.approve(op.id, params(op))).state, 'done');
    assert.equal(s.counts().starts, 2);
  } finally { s.dirs.cleanup(); }
});

test('a delayed history read cannot overwrite a terminal result from a newer execution', async () => {
  const s = setup(); let finish;
  try {
    const op = await s.operations.propose({ hostId: 'web', verb: 'restart', arg: 'nginx.service' });
    s.operations.store.update((rows) => { rows[0].state = 'unknown'; });
    const recovery = createOperations({ dataDir: s.dirs.dataDir, projectStore: s.projectStore, snapshotStore: {},
      collector: { runVerb: () => new Promise((resolve) => { finish = resolve; }) } });
    const pending = recovery.reconcile(op.id);
    s.operations.store.update((rows) => { rows[0].state = 'done'; });
    finish({ result: 'ok', stdout: JSON.stringify([{ operationId: op.id, instanceId: op.instanceId, verb: op.verb, arg: op.arg, state: 'running' }]) });
    assert.equal((await pending).state, 'done');
    assert.equal(recovery.get(op.id).state, 'done');
  } finally { s.dirs.cleanup(); }
});
