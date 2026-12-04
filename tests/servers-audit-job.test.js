import '../tests/helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServerAuditJob } from '../lib/servers/audit-job.js';
import { applySettingsPatch } from '../lib/routes/settings-routes.js';
import { createFindingsStore } from '../lib/servers/findings-store.js';
import { createPeriodicJobRunner } from '../lib/periodic-job-runner.js';

function fixture(overrides = {}) {
  let time = Date.parse('2026-11-01T00:00:00Z');
  const calls = [];
  const projectStore = { list: () => [{ environments: [{ hosts: [{ id: 'host1' }] }] }] };
  const snapshotStore = { root: '/tmp', latest: () => null, list: () => [] };
  const findingsStore = { expectedAccess: () => ({}), applyFindings: (...args) => { calls.push(['apply', ...args]); return { opened: [], reopened: [] }; } };
  const collector = { collect: async (...args) => { calls.push(['collect', ...args]); return overrides.result || { result: 'timeout' }; } };
  const job = createServerAuditJob({ projectStore, snapshotStore, findingsStore, collector, now: () => new Date(time), random: () => 0, delay: async () => {}, readSettings: () => overrides.settings || {}, ...overrides });
  return { job, calls, advance: (ms) => { time += ms; } };
}

test('serverAudit setting patch validates the boolean enabled flag', async () => {
  const settings = {};
  assert.deepEqual(await applySettingsPatch({ body: { serverAudit: { enabled: true } } }, settings), { changed: true });
  assert.deepEqual(settings.serverAudit, { enabled: true });
  const invalid = await applySettingsPatch({ body: { serverAudit: { enabled: 'yes' } } }, settings);
  assert.equal(invalid.error.status, 400);
});

test('disabled setting prevents collector connections', async () => {
  const off = fixture({ settings: { serverAudit: { enabled: false } } });
  assert.equal(off.job.isEnabled(), false);
  const runner = createPeriodicJobRunner();
  runner.register(off.job);
  assert.equal(await runner.runNow('server_audit_daily'), true);
  assert.deepEqual(off.calls, []);
});

test('enabled setting with restore pause is blocked by the periodic runner runNow path', async () => {
  const paused = fixture({ settings: { serverAudit: { enabled: true } }, shouldSkipAutomaticWork: () => true });
  assert.equal(paused.job.isEnabled(), false);
  const runner = createPeriodicJobRunner();
  runner.register(paused.job);
  assert.equal(await runner.runNow('server_audit_daily'), true);
  assert.deepEqual(paused.calls, []);
});

test('scheduled job uses audit pool and skips hosts with a snapshot newer than 24 hours', async () => {
  let taken = 0;
  const f = fixture({ settings: { serverAudit: { enabled: true } }, limiter: { take: () => { taken += 1; return { ok: true }; } } });
  f.job.isEnabled = () => true;
  await f.job.run();
  assert.equal(f.calls.filter(([kind]) => kind === 'collect').length, 1);
  assert.equal(f.calls[0][2].caller, 'schedule');
  assert.equal(taken, 0, 'collector owns the limiter and receives the scheduled audit caller');
  const recent = fixture({ snapshotStore: { root: '/tmp', latest: () => ({ at: '2026-11-01T00:00:00Z' }), list: () => [] } });
  recent.job.isEnabled = () => true;
  await recent.job.run();
  assert.equal(recent.calls.length, 0);
});

test('jump audit-key denial records a finding and limits each host to one attempt per day', async () => {
  const f = fixture({ result: { result: 'jump-needs-audit-key' } });
  f.job.isEnabled = () => true;
  await f.job.run();
  f.advance(60 * 60 * 1000);
  await f.job.run();
  assert.equal(f.calls.filter(([kind]) => kind === 'collect').length, 1);
  const applied = f.calls.find(([kind]) => kind === 'apply');
  assert.ok(applied);
  assert.equal(applied[2][0].ruleId, 'jump-needs-audit-key');
  assert.equal(applied[2][0].severity, 'medium');
});

test('three consecutive collector errors produce host-unreachable', async () => {
  const f = fixture();
  f.job.isEnabled = () => true;
  for (let i = 0; i < 3; i += 1) { await f.job.run(); f.advance(24 * 60 * 60 * 1000 + 1); }
  const applied = f.calls.filter(([kind]) => kind === 'apply');
  assert.equal(applied.at(-1)[2][0].ruleId, 'host-unreachable');
});

test('findings applied by the job are immediately visible through the shared consumer store', async () => {
  const visible = [];
  const sharedStore = { expectedAccess: () => ({}), applyFindings: (_host, findings) => { visible.push(...findings); return { opened: [], reopened: [] }; } };
  const f = fixture({ findingsStore: sharedStore });
  f.job.isEnabled = () => true;
  for (let i = 0; i < 3; i += 1) { await f.job.run(); f.advance(24 * 60 * 60 * 1000 + 1); }
  assert.equal(visible.at(-1).ruleId, 'host-unreachable');
});

test('collector errors do not resolve existing snapshot findings', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-audit-findings-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createFindingsStore({ dataDir });
  const snapshotFinding = {
    id: 'sf_snapshot_finding', key: 'snapshot-rule:detail', ruleId: 'password-authentication', severity: 'high',
    hostId: 'host1', title: 'Password authentication enabled', details: { value: 'yes' },
  };

  for (const result of [{ result: 'jump-needs-audit-key' }, { result: 'timeout' }]) {
    store.applyFindings('host1', [snapshotFinding], new Date('2026-11-01T00:00:00Z'));
    let time = Date.parse('2026-11-02T00:00:00Z');
    const projectStore = { list: () => [{ environments: [{ hosts: [{ id: 'host1' }] }] }] };
    const job = createServerAuditJob({
      projectStore,
      snapshotStore: { latest: () => null, list: () => [] },
      findingsStore: store,
      collector: { collect: async () => result },
      now: () => new Date(time),
    });
    if (result.result === 'timeout') {
      for (let i = 0; i < 3; i += 1) {
        await job.run();
        time += 24 * 60 * 60 * 1000 + 1;
      }
    } else {
      await job.run();
    }
    const retained = store.listByHost('host1').find((finding) => finding.key === snapshotFinding.key);
    assert.equal(retained.state, 'open', `${result.result} must preserve snapshot-derived findings`);
  }
});

test('daily audit uses fresh ops fingerprints, skips missing ops, persists failures and preserves unresolved ops alerts', async (t) => {
  const { createSnapshotStore } = await import('../lib/servers/snapshot-store.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-audit-ops-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let time = Date.parse('2026-11-01T00:00:00Z'); let installed = false; let historyCalls = 0; let failure = false; let historyStdout = null;
  const snapshots = createSnapshotStore({ dataDir }); const findings = createFindingsStore({ dataDir });
  const notifications = [];
  const projectStore = { ensureInstanceId: () => 'instance', list: () => [{ environments: [{ hosts: [{ id: 'web' }] }] }] };
  let history = [{ operationId: 'missing-approval', instanceId: 'instance', verb: 'restart', arg: 'nginx.service', state: 'done', startedAt: '2026-11-02T00:00:00Z' }];
  const options = { dataDir, projectStore, snapshotStore: snapshots, findingsStore: findings, now: () => new Date(time),
    notify: async (result) => notifications.push(...result.opened, ...result.reopened),
    collector: { collect: async () => {
      if (failure) return { result: 'timeout' };
      snapshots.save('web', { at: new Date(time).toISOString(), snapshot: { schemaVersion: 2, users: [], ops: { installed, restartUnits: [], managedKeyFingerprints: [] } } });
      return { result: 'ok' };
    }, runVerb: async (_host, verb, args, opts) => { historyCalls++; assert.equal(verb, 'ops-history'); assert.equal(opts.caller, 'schedule'); assert.ok(/^\d+$/.test(args[0])); return { result: 'ok', stdout: historyStdout ?? JSON.stringify(history) }; } } };
  await createServerAuditJob(options).run(); assert.equal(historyCalls, 0);
  installed = true; time += 86400_001;
  await createServerAuditJob(options).run(); assert.equal(historyCalls, 1);
  assert.ok(notifications.some((f) => f.ruleId === 'ops-without-approval' && f.severity === 'critical'));
  assert.ok(findings.runtimeState('web').lastOpsReadAt);
  time += 86400_001; history = [];
  await createServerAuditJob(options).run();
  assert.equal(findings.listByHost('web').find((f) => f.ruleId === 'ops-without-approval').state, 'open');
  // A malformed history neither aborts the run nor resolves or advances the ops read.
  const readAt = findings.runtimeState('web').lastOpsReadAt;
  time += 86400_001; historyStdout = '{truncated';
  await createServerAuditJob(options).run();
  assert.equal(findings.listByHost('web').find((f) => f.ruleId === 'ops-without-approval').state, 'open');
  assert.equal(findings.runtimeState('web').lastOpsReadAt, readAt);
  historyStdout = null;
  failure = true;
  for (let i = 0; i < 3; i++) { time += 86400_001; await createServerAuditJob(options).run(); }
  assert.ok(findings.listByHost('web').some((f) => f.ruleId === 'host-unreachable' && f.state === 'open'));
  const lastCalls = historyCalls;
  await createServerAuditJob(options).run(); assert.equal(historyCalls, lastCalls);
});

test('scheduled audit retains host-key and audit package denial findings', async () => {
  for (const [result, ruleId] of [['host-key-changed', 'host-key-changed'], ['target-auth-denied', 'audit-package-outdated'], ['jump-target-not-permitted', 'audit-package-outdated']]) {
    const f = fixture({ result: { result } }); await f.job.run();
    assert.ok(f.calls.find(([kind]) => kind === 'apply')[2].some((finding) => finding.ruleId === ruleId));
  }
});

test('a corrupt fresh snapshot fails closed and preserves existing findings', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-audit-corrupt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createFindingsStore({ dataDir });
  store.applyFindings('host1', [{ id: 'retained', key: 'existing:critical', severity: 'critical', ruleId: 'grant-unknown-key' }]);
  const f = fixture({ dataDir, findingsStore: store, result: { result: 'ok' }, readFileSync: () => '{corrupt',
    snapshotStore: { root: '/tmp', latest: () => null, list: () => [{ name: 'snapshot.json' }] } });
  await assert.rejects(f.job.run(), { code: 'serverSnapshotStorageUnavailable' });
  assert.equal(store.listByHost('host1')[0].state, 'open');
});
