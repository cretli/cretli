import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-port-exposure-'));
process.env.CURSOR_REMOTE_TEST_DATA_DIR = path.join(temp, 'data');
const auth = await import('../lib/auth.js');
const { createPortExposureService, closeRetryDelayMs, CLOSE_RETRY_MAX_MS } = await import('../lib/port-exposure/service.js');
const { createExposureLedger } = await import('../lib/port-exposure/ledger.js');
const { normalizePortExposurePolicy } = await import('../lib/port-exposure/policy.js');
const { createBackend, selectBackendKind } = await import('../lib/port-exposure/backends.js');
const { registerPortExposureRoutes } = await import('../lib/routes/port-exposure-routes.js');

let seq = 0;
const nextFile = () => path.join(temp, `ledger-${seq += 1}.json`);

const natReport = (over = {}) => ({
  platform: 'wsl2', networkingMode: 'nat', wslAddresses: ['172.20.0.2'], listeners: [], portproxy: [], ...over,
});

/** Fake Windows executor recording every operation and keeping portproxy state. */
function fakeExecutor() {
  const calls = [];
  const rules = { portproxy: [], firewall: [] };
  return {
    calls, rules,
    async run(op) {
      calls.push(op);
      if (op.op === 'portproxy-add') rules.portproxy.push({ listenAddress: '0.0.0.0', listenPort: op.port, connectAddress: op.connectAddress, connectPort: op.port });
      if (op.op === 'portproxy-delete') rules.portproxy = rules.portproxy.filter((r) => r.listenPort !== op.port);
      if (op.op === 'firewall-add') rules.firewall.push(op.port);
      if (op.op === 'firewall-delete') rules.firewall = rules.firewall.filter((p) => p !== op.port);
      return { ok: true };
    },
    async listRules() { return { portproxy: [...rules.portproxy], firewall: [...rules.firewall] }; },
  };
}

function setup({ report = natReport(), executor = null, policy = {}, makeBackend, start = Date.parse('2026-01-01T00:00:00Z') } = {}) {
  const state = { report, t: start };
  const ledger = createExposureLedger({ file: nextFile() });
  const service = createPortExposureService({
    ledger,
    getPolicy: () => normalizePortExposurePolicy(policy),
    getReport: async () => state.report,
    executor,
    makeBackend,
    now: () => state.t,
  });
  return { state, ledger, service, executor };
}
const op = { kind: 'operator' };

test('hard blocks return distinct codes', async () => {
  const { service } = setup({ report: natReport({ listeners: [{ address: '127.0.0.1', port: 4000, pid: 1, command: 'node' }] }) });
  assert.equal((await service.expose({ port: 9222 }, op)).error, 'port-denylisted');
  assert.equal((await service.expose({ port: 80 }, op)).error, 'port-out-of-range');
  assert.equal((await service.expose({ port: 4000 }, op)).error, 'port-loopback-only');
  assert.equal((await service.expose({ port: 'abc' }, op)).error, 'port-invalid');
  assert.equal((await service.expose({ port: 70000 }, op)).error, 'port-invalid');
  const codes = new Set(['port-denylisted', 'port-out-of-range', 'port-loopback-only', 'port-invalid']);
  assert.equal(codes.size, 4);
});

test('denylist is configurable and keeps the built-in debug ports', () => {
  const p = normalizePortExposurePolicy({ denylist: [4500], agentMode: 'bogus' });
  assert.ok(p.denylist.includes(4500) && p.denylist.includes(9222));
  assert.equal(p.agentMode, 'ask');
});

test('a listener on 0.0.0.0 is not loopback-only', async () => {
  const { service } = setup({ report: natReport({ listeners: [{ address: '0.0.0.0', port: 4000 }, { address: '127.0.0.1', port: 4000 }] }) });
  assert.equal((await service.expose({ port: 4000 }, op)).ok, true);
});

test('TTL closes the entry and records the actor', async () => {
  const { service, ledger, state } = setup({ executor: fakeExecutor() });
  const r = await service.expose({ port: 4000, ttlMs: 120_000 }, op);
  assert.equal(r.entry.state, 'active');
  state.t += 60_000;
  assert.deepEqual((await service.sweepExpired()).closed, []);
  state.t += 61_000;
  assert.deepEqual((await service.sweepExpired()).closed, [4000]);
  assert.equal(ledger.open().length, 0);
  assert.equal(ledger.history()[0].closedBy, 'system:ttl');
});

test('requested TTL is clamped to the policy maximum', async () => {
  const { service, state } = setup({ policy: { maxTtlMs: 600_000 } });
  const r = await service.expose({ port: 4000, ttlMs: 99_999_999 }, op);
  assert.equal(Date.parse(r.entry.expiresAt) - state.t, 600_000);
});

test('app stop closes only that app\'s exposures', async () => {
  const exec = fakeExecutor();
  const { service, ledger } = setup({ executor: exec });
  await service.expose({ port: 4000, owner: 'app:web' }, op);
  await service.expose({ port: 4001, owner: 'app:api' }, op);
  await service.expose({ port: 4002 }, op);
  assert.deepEqual((await service.closeForApp('web')).closed, [4000]);
  assert.deepEqual(ledger.open().map((e) => e.port).sort(), [4001, 4002]);
  assert.equal(ledger.history()[0].closedBy, 'system:app-stop:web');
  assert.ok(!exec.rules.portproxy.some((r) => r.listenPort === 4000));
});

test('app stop leaves the exposure of the same app id in another project open', async () => {
  const { service, ledger } = setup({ executor: fakeExecutor() });
  const [a, b] = ['a', 'b'].map((name) => fs.mkdtempSync(path.join(temp, `project-${name}-`)));
  const link = path.join(temp, 'project-a-link');
  fs.symlinkSync(a, link);
  await service.expose({ port: 4000, owner: 'app:web', workspaceFolder: link }, op);
  await service.expose({ port: 4001, owner: 'app:web', workspaceFolder: b }, op);
  await service.expose({ port: 4002, owner: 'app:web' }, op); // An entry without a project closes on any match.
  assert.deepEqual((await service.closeForApp('web', a)).closed, [4000, 4002]);
  assert.deepEqual(ledger.open().map((e) => [e.port, e.workspace]), [[4001, b]]);
  assert.equal((await service.expose({ port: 4003, owner: 'app:web', workspaceFolder: 'relative' }, op)).error, 'workspace-invalid');
});

test('reconcile after a WSL IP change rewrites only ledger rules', async () => {
  const exec = fakeExecutor();
  const { service, state, ledger } = setup({ executor: exec });
  await service.expose({ port: 4000 }, op);
  // A foreign rule that happens to exist on another port.
  const foreign = { listenAddress: '0.0.0.0', listenPort: 5000, connectAddress: '172.20.0.2', connectPort: 5000 };
  exec.rules.portproxy.push(foreign);
  state.report = natReport({ wslAddresses: ['172.20.0.9'], portproxy: [...exec.rules.portproxy] });
  exec.calls.length = 0;
  const r = await service.reconcile();
  assert.deepEqual(r.changed, [4000]);
  assert.equal(ledger.get(4000).targetIp, '172.20.0.9');
  assert.ok(exec.calls.length > 0);
  assert.ok(exec.calls.every((c) => c.port === 4000), 'only the ledger port is touched');
  assert.equal(exec.rules.portproxy.find((x) => x.listenPort === 4000).connectAddress, '172.20.0.9');
  assert.equal(exec.rules.portproxy.find((x) => x.listenPort === 5000).connectAddress, '172.20.0.2');
  assert.deepEqual(r.foreign.map((f) => f.port), [5000]);
});

test('reconcile after a switch to mirrored moves NAT entries to the mirrored backend and removes their portproxy', async () => {
  const exec = fakeExecutor();
  const { service, state, ledger } = setup({ executor: exec });
  const created = (await service.expose({ port: 4000, ttlMs: 600_000 }, op)).entry;
  assert.equal(created.backend, 'wsl-nat');
  // In mirrored mode `hostname -I` reports the Windows LAN address: it must never become a portproxy target.
  state.report = natReport({ networkingMode: 'mirrored', wslAddresses: ['172.16.10.33'], portproxy: [...exec.rules.portproxy] });
  exec.calls.length = 0;
  const r = await service.reconcile();
  assert.deepEqual(r.changed, [4000]);
  const moved = ledger.get(4000);
  assert.equal(moved.backend, 'wsl-mirrored');
  assert.equal(moved.state, 'active');
  assert.equal(moved.migratedFrom, 'wsl-nat');
  assert.equal(moved.targetIp, undefined);
  assert.equal(moved.owner, created.owner);
  assert.equal(moved.expiresAt, created.expiresAt);
  assert.ok(!exec.rules.portproxy.some((x) => x.listenPort === 4000));
  assert.ok(exec.rules.firewall.includes(4000));
  assert.ok(!exec.calls.some((c) => c.op === 'portproxy-add'));
  // The next pass leaves the migrated entry alone.
  exec.calls.length = 0;
  state.report = natReport({ networkingMode: 'mirrored', wslAddresses: ['172.16.10.33'], portproxy: [...exec.rules.portproxy] });
  assert.deepEqual((await service.reconcile()).changed, []);
  assert.ok(!exec.calls.some((c) => c.op === 'portproxy-add'));
});

test('reconcile after a switch back to NAT moves mirrored entries to the NAT backend', async () => {
  const exec = fakeExecutor();
  const { service, state, ledger } = setup({ executor: exec, report: natReport({ networkingMode: 'mirrored', wslAddresses: ['172.16.10.33'] }) });
  await service.expose({ port: 4000 }, op);
  assert.equal(ledger.get(4000).backend, 'wsl-mirrored');
  state.report = natReport({ wslAddresses: ['172.20.0.7'] });
  assert.deepEqual((await service.reconcile()).changed, [4000]);
  const moved = ledger.get(4000);
  assert.equal(moved.backend, 'wsl-nat');
  assert.equal(moved.targetIp, '172.20.0.7');
  assert.equal(exec.rules.portproxy.find((x) => x.listenPort === 4000).connectAddress, '172.20.0.7');
});

test('without a helper the mode switch keeps the removal and new commands for the operator', async () => {
  const { service, state, ledger } = setup();
  await service.expose({ port: 4000 }, op);
  state.report = natReport({ networkingMode: 'mirrored', wslAddresses: ['172.16.10.33'] });
  await service.reconcile();
  const moved = ledger.get(4000);
  assert.equal(moved.backend, 'wsl-mirrored');
  assert.equal(moved.state, 'pending_manual');
  assert.ok(moved.commands.some((c) => /portproxy delete/.test(c)), 'the NAT rule removal is kept');
  assert.ok(!moved.commands.some((c) => /portproxy add/.test(c)));
});

test('networkingMode none leaves WSL entries untouched', async () => {
  const exec = fakeExecutor();
  const { service, state, ledger } = setup({ executor: exec });
  await service.expose({ port: 4000 }, op);
  const before = ledger.get(4000);
  // A failed mirrored setup: `hostname -I` lists only Docker bridges.
  state.report = natReport({ networkingMode: 'none', wslAddresses: ['172.17.0.1'], portproxy: [...exec.rules.portproxy] });
  exec.calls.length = 0;
  assert.deepEqual((await service.reconcile()).changed, []);
  assert.deepEqual(exec.calls, []);
  assert.deepEqual(ledger.get(4000), before);
});

test('reconcile flags drift when a rule is missing and no helper can recreate it', async () => {
  const { service, ledger, state } = setup({ report: natReport({ portproxy: [] }) });
  await service.expose({ port: 4000 }, op);
  state.report = natReport({ portproxy: [] });
  // Without a helper the entry is pending_manual and keeps waiting.
  await service.reconcile();
  assert.equal(ledger.get(4000).state, 'pending_manual');
  // Once diagnostics confirm the rule it becomes active; if the rule later vanishes it drifts.
  state.report = natReport({ portproxy: [{ listenAddress: '0.0.0.0', listenPort: 4000, connectAddress: '172.20.0.2', connectPort: 4000 }] });
  await service.reconcile();
  assert.equal(ledger.get(4000).state, 'active');
  state.report = natReport({ portproxy: [] });
  await service.reconcile();
  assert.equal(ledger.get(4000).state, 'drift');
});

for (const networkingMode of ['nat', 'mirrored']) {
  test(`${networkingMode}: reconcile retries a helper failure without changing authorization or expiry`, async () => {
    const exec = fakeExecutor();
    const run = exec.run;
    let error = 'no_user_session';
    exec.run = async (operation) => {
      if (error) { exec.calls.push(operation); return { ok: false, error }; }
      return run(operation);
    };
    const { service, ledger, state } = setup({ executor: exec, report: natReport({ networkingMode }) });
    const actor = { kind: 'agent', chatId: 'original' };
    const { entry: original } = await service.expose({ port: 4000, reason: 'preview', ttlMs: 120_000 }, actor, { consented: true });
    assert.equal(original.state, 'pending_manual');
    assert.equal(original.lastError, 'no_user_session');
    state.t += 30_000;
    error = null;
    exec.calls.length = 0;
    // Another chat cannot take over the pending exposure or extend its TTL.
    assert.equal((await service.expose({ port: 4000, ttlMs: 999_999 }, { kind: 'agent', chatId: 'other' }, { consented: true })).error, 'already-exposed');
    assert.equal((await service.close(4000, { kind: 'agent', chatId: 'other' })).error, 'close-forbidden');
    assert.deepEqual(exec.calls, []);
    assert.deepEqual((await service.reconcile()).changed, [4000]);
    const recovered = ledger.get(4000);
    assert.equal(recovered.state, 'active');
    assert.equal(recovered.lastError, undefined);
    assert.equal(recovered.commands, undefined);
    for (const field of ['owner', 'createdBy', 'reason', 'createdAt', 'expiresAt', 'backend']) {
      assert.equal(recovered[field], original[field], field);
    }
    assert.deepEqual(exec.calls.map((c) => c.op), networkingMode === 'nat' ? ['portproxy-add', 'firewall-add'] : ['firewall-add']);
    state.t = Date.parse(original.expiresAt);
    assert.deepEqual((await service.sweepExpired()).closed, [4000]);
    assert.equal(ledger.history()[0].closeReason, 'expired');
  });

test(`${networkingMode}: persistent helper error stays pending until diagnostics confirm the manual fallback`, async () => {
    const exec = fakeExecutor();
    const run = exec.run;
    let error = 'no_user_session';
    exec.run = async (operation) => {
      if (operation.op === 'firewall-add') { exec.calls.push(operation); return { ok: false, error }; }
      return run(operation);
    };
    const { service, ledger, state } = setup({ executor: exec, report: natReport({ networkingMode }) });
    const { entry: original } = await service.expose({ port: 4000, owner: 'app:preview' }, op);
    if (networkingMode === 'nat') exec.rules.portproxy = [{ listenAddress: '0.0.0.0', listenPort: 4000, connectAddress: '172.20.0.2', connectPort: 4000 }];
    if (networkingMode === 'mirrored') exec.rules.firewall = [4000];
    state.report.portproxy = exec.rules.portproxy;
    error = 'helper_busy';
    state.report.portproxy = networkingMode === 'nat' ? exec.rules.portproxy : [];
    const first = await service.reconcile();
    if (networkingMode === 'nat') {
      // NAT diagnostics confirm the manually added portproxy for the current WSL IP.
      assert.deepEqual(first.changed, [4000]);
      assert.equal(ledger.get(4000).state, 'active');
      assert.equal(ledger.get(4000).targetIp, '172.20.0.2');
      assert.equal(ledger.get(4000).lastError, 'helper_busy');
      assert.equal(ledger.get(4000).owner, original.owner);
      assert.equal(ledger.get(4000).expiresAt, original.expiresAt);
      assert.equal(ledger.get(4000).commands, undefined);
    } else {
      // Mirrored rules are confirmed only through executor.listRules.
      assert.deepEqual(first.changed, [4000]);
      assert.equal(ledger.get(4000).state, 'active');
      assert.equal(ledger.get(4000).lastError, 'helper_busy');
    }
    assert.equal(ledger.get(4000).owner, original.owner);
    assert.equal(ledger.get(4000).expiresAt, original.expiresAt);
  });
}

for (const phase of ['probe', 'expose']) {
  test(`helper retry preserves the entry when ${phase} throws`, async () => {
    let reconciled = false;
    const backend = {
      async probe() { if (phase === 'probe') throw new Error('unavailable'); return { canExecute: true }; },
      async expose() { throw new Error('unavailable'); },
      async reconcile() { reconciled = true; return { updates: [] }; },
    };
    const { service, ledger, state } = setup({ makeBackend: () => backend });
    ledger.put({ port: 4000, backend: 'wsl-nat', owner: 'user', state: 'pending_manual', lastError: 'no_user_session', expiresAt: new Date(state.t + 60_000).toISOString() });
    const before = ledger.get(4000);
    assert.deepEqual((await service.reconcile()).changed, []);
    assert.deepEqual(ledger.get(4000), before);
    assert.equal(reconciled, true, 'Diagnostic reconciliation remains available after a failed helper retry.');
  });
}

for (const guard of ['expired', 'denylisted', 'out-of-range', 'loopback-only', 'agent-disabled', 'close_pending', 'closed', 'manual-pending', 'local-ip-error', 'missing-ip', 'no-executor', 'manual-backend']) {
  test(`helper retry guard: ${guard}`, async () => {
    const exec = fakeExecutor();
    const policy = {};
    const { service, ledger, state } = setup({ executor: guard === 'no-executor' ? null : exec, policy });
    ledger.put({
      port: 4000, backend: guard === 'manual-backend' ? 'manual' : 'wsl-nat',
      owner: 'chat:original', createdBy: 'chat:original', reason: 'preview',
      createdAt: new Date(state.t).toISOString(), expiresAt: new Date(state.t + 60_000).toISOString(),
      state: 'pending_manual', lastError: 'no_user_session',
    });
    if (guard === 'expired') state.t += 60_000;
    if (guard === 'denylisted') policy.denylist = [4000];
    if (guard === 'out-of-range') policy.range = { min: 5000, max: 6000 };
    if (guard === 'loopback-only') state.report.listeners = [{ port: 4000, address: '127.0.0.1' }];
    if (guard === 'agent-disabled') policy.agentMode = 'never';
    if (guard === 'close_pending' || guard === 'closed') ledger.patch(4000, { state: guard });
    if (guard === 'manual-pending') ledger.patch(4000, { lastError: undefined });
    if (guard === 'local-ip-error') ledger.patch(4000, { lastError: 'wsl-ip-unknown' });
    if (guard === 'local-ip-error' || guard === 'missing-ip') state.report.wslAddresses = [];
    const before = [...ledger.open(), ...ledger.history()];
    await service.reconcile();
    assert.deepEqual(exec.calls, []);
    assert.deepEqual([...ledger.open(), ...ledger.history()], before);
  });
}

test('missing rule with a helper is recreated', async () => {
  const exec = fakeExecutor();
  const { service, ledger, state } = setup({ executor: exec });
  await service.expose({ port: 4000 }, op);
  exec.rules.portproxy = [];
  state.report = natReport({ portproxy: [] });
  await service.reconcile();
  assert.equal(exec.rules.portproxy.length, 1);
  assert.equal(ledger.get(4000).state, 'active');
});

test('close of a rule outside the ledger is refused and executes nothing', async () => {
  const exec = fakeExecutor();
  exec.rules.portproxy.push({ listenAddress: '0.0.0.0', listenPort: 5000, connectAddress: '172.20.0.2', connectPort: 5000 });
  const { service } = setup({ executor: exec, report: natReport({ portproxy: exec.rules.portproxy }) });
  const r = await service.close(5000, op);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not-in-ledger');
  assert.equal(exec.calls.length, 0);
  assert.equal(exec.rules.portproxy.length, 1);
});

test('foreign rule on a denylisted port yields a warning and command, and is never removed', async () => {
  const exec = fakeExecutor();
  const report = natReport({ portproxy: [{ listenAddress: '0.0.0.0', listenPort: 9222, connectAddress: '172.20.0.2', connectPort: 9222 }] });
  const { service } = setup({ executor: exec, report });
  const r = await service.reconcile();
  assert.equal(r.foreign[0].warning, 'foreign-denylisted-port');
  assert.match(r.foreign[0].command, /portproxy delete v4tov4 listenport=9222/);
  assert.equal(exec.calls.length, 0);
});

test('agent can close only its own exposure; operator can close any', async () => {
  const { service, ledger } = setup({ executor: fakeExecutor(), policy: { agentMode: 'allow_in_range' } });
  const a = await service.expose({ port: 4000 }, { kind: 'agent', chatId: 'c1' });
  assert.equal(a.entry.owner, 'chat:c1');
  assert.equal(a.entry.createdBy, 'chat:c1');
  await service.expose({ port: 4001 }, { kind: 'agent', chatId: 'c2' });
  await service.expose({ port: 4002, owner: 'app:x' }, op);
  const denied = await service.close(4001, { kind: 'agent', chatId: 'c1' });
  assert.equal(denied.error, 'close-forbidden');
  assert.equal((await service.close(4002, { kind: 'agent', chatId: 'c1' })).error, 'close-forbidden');
  assert.equal(ledger.open().length, 3);
  assert.equal((await service.close(4000, { kind: 'agent', chatId: 'c1' })).ok, true);
  assert.equal((await service.close(4001, op)).ok, true);
  assert.deepEqual(ledger.history().map((e) => e.closedBy), ['chat:c1', 'user']);
});

test('agent mode policy: ask and never refuse, an agent cannot claim another owner', async () => {
  const ask = setup();
  assert.equal((await ask.service.expose({ port: 4000 }, { kind: 'agent', chatId: 'c1' })).error, 'agent-approval-required');
  const never = setup({ policy: { agentMode: 'never' } });
  assert.equal((await never.service.expose({ port: 4000 }, { kind: 'agent', chatId: 'c1' })).error, 'agent-exposure-disabled');
  const allow = setup({ policy: { agentMode: 'allow_in_range' } });
  const r = await allow.service.expose({ port: 4000, owner: 'user' }, { kind: 'agent', chatId: 'c1' });
  assert.equal(r.entry.owner, 'chat:c1');
  // Hard blocks apply to agents too.
  assert.equal((await allow.service.expose({ port: 9222 }, { kind: 'agent', chatId: 'c1' })).error, 'port-denylisted');
  assert.equal((await ask.service.expose({ port: 4000, owner: 'chat:other' }, op)).error, 'owner-invalid');
});

test('fake backend is driven through the interface', async () => {
  const calls = [];
  const fake = {
    kind: 'wsl-nat',
    async probe() { return { kind: 'wsl-nat', canExecute: true, notes: [] }; },
    async list() { return []; },
    async expose(port) { calls.push(['expose', port]); return { state: 'active', commands: [] }; },
    async close(port) { calls.push(['close', port]); return { state: 'closed', commands: [] }; },
    async reconcile(entries) { calls.push(['reconcile', entries.map((e) => e.port)]); return { updates: [{ port: 4000, patch: { state: 'drift' } }, { port: 7777, patch: { state: 'active' } }] }; },
  };
  const { service, ledger } = setup({ makeBackend: () => fake });
  await service.expose({ port: 4000 }, op);
  const r = await service.reconcile();
  assert.deepEqual(r.changed, [4000]); // The update for 7777 (not in the ledger) is discarded.
  assert.equal(ledger.get(7777), null);
  await service.close(4000, op);
  assert.deepEqual(calls.map((c) => c[0]), ['expose', 'reconcile', 'close']);
});

test('executor failure on close keeps the entry managed', async () => {
  const exec = fakeExecutor();
  const { service, ledger } = setup({ executor: exec });
  await service.expose({ port: 4000 }, op);
  exec.run = async () => ({ ok: false, error: 'boom' });
  const r = await service.close(4000, op);
  assert.equal(r.error, 'close-failed');
  assert.equal(ledger.get(4000).state, 'active');
});

test('a failing TTL close backs off exponentially, notifies once, and a success clears the streak', async () => {
  const exec = fakeExecutor();
  const notes = [];
  const state = { report: natReport(), t: Date.parse('2026-01-01T00:00:00Z') };
  const ledger = createExposureLedger({ file: nextFile() });
  const service = createPortExposureService({
    ledger, executor: exec, getPolicy: () => normalizePortExposurePolicy({}), getReport: async () => state.report,
    now: () => state.t, notify: (e) => notes.push(e),
  });
  await service.expose({ port: 4000, ttlMs: 60_000 }, op);
  const working = exec.run;
  let closeCalls = 0;
  exec.run = async (operation) => {
    if (operation.op.endsWith('-delete')) { closeCalls += 1; return { ok: false, error: 'internal' }; }
    return working(operation);
  };
  state.t += 61_000;
  assert.deepEqual((await service.sweepExpired()).closed, []);
  const first = ledger.get(4000);
  assert.equal(first.closeFailures, 1);
  assert.equal(Date.parse(first.nextCloseAttemptAt) - state.t, 30_000);
  const callsAfterFirst = closeCalls;
  state.t += 29_000;
  await service.sweepExpired();
  assert.equal(closeCalls, callsAfterFirst, 'no retry inside the backoff window');
  // Four more failures, each after its own window: 30 s, 60 s, 120 s, 240 s.
  for (let i = 0; i < 4; i += 1) {
    state.t = Date.parse(ledger.get(4000).nextCloseAttemptAt);
    await service.sweepExpired();
  }
  const fifth = ledger.get(4000);
  assert.equal(fifth.closeFailures, 5);
  assert.equal(Date.parse(fifth.nextCloseAttemptAt) - state.t, 8 * 60_000);
  assert.equal(notes.length, 1);
  assert.deepEqual({ ...notes[0], since: undefined }, { kind: 'close-stuck', port: 4000, owner: 'user', error: 'internal', failures: 5, since: undefined });
  assert.equal(notes[0].since, first.closeFailingSince);
  state.t = Date.parse(fifth.nextCloseAttemptAt);
  await service.sweepExpired();
  assert.equal(notes.length, 1, 'notified once per streak');
  assert.equal(closeRetryDelayMs(20), CLOSE_RETRY_MAX_MS);
  // A manual close is not held back by the backoff, and success ends the streak.
  exec.run = working;
  const closed = await service.close(4000, op);
  assert.equal(closed.closeState, 'closed');
  const done = ledger.history().at(-1);
  assert.equal(done.closeFailures, undefined);
  assert.equal(done.nextCloseAttemptAt, undefined);
  assert.equal(done.closeReason, 'requested');
});

const proxyRule = (port) => ({ listenAddress: '0.0.0.0', listenPort: port, connectAddress: '172.20.0.2', connectPort: port });

test('manual close keeps the entry open as close_pending with removal commands; reconcile confirms removal', async () => {
  const { service, ledger, state } = setup();
  await service.expose({ port: 4000 }, op);
  state.report = natReport({ availability: { portproxy: true }, portproxy: [proxyRule(4000)] });
  await service.reconcile();
  assert.equal(ledger.get(4000).state, 'active');

  const r = await service.close(4000, op);
  assert.equal(r.ok, true);
  assert.equal(r.closeState, 'pending_manual');
  assert.match(r.commands.join('\n'), /portproxy delete v4tov4 listenport=4000/);
  assert.equal(ledger.get(4000).state, 'close_pending');
  assert.equal(ledger.get(4000).closeRequestedBy, 'user');
  assert.equal(ledger.history().length, 0);

  // Idempotent: a second call refreshes the commands and keeps one open entry.
  const again = await service.close(4000, op);
  assert.equal(again.closeState, 'pending_manual');
  assert.equal(ledger.open().length, 1);

  // Rule still observed: stays pending, and is not repaired or recreated.
  await service.reconcile();
  assert.equal(ledger.get(4000).state, 'close_pending');

  // Diagnostics show the rule gone: closed with the requesting actor recorded.
  state.report = natReport({ availability: { portproxy: true }, portproxy: [] });
  const rec = await service.reconcile();
  assert.deepEqual(rec.changed, [4000]);
  assert.equal(ledger.open().length, 0);
  assert.equal(ledger.history()[0].closedBy, 'user');
  assert.equal(ledger.history()[0].closeReason, 'requested');
});

test('an unavailable portproxy probe never confirms a pending close', async () => {
  const { service, ledger, state } = setup();
  await service.expose({ port: 4000 }, op);
  await service.close(4000, op);
  state.report = natReport({ availability: { portproxy: false }, portproxy: [] });
  await service.reconcile();
  assert.equal(ledger.get(4000).state, 'close_pending');
});

test('TTL expiry and app stop without a helper also stay pending until confirmed', async () => {
  const { service, ledger, state } = setup();
  await service.expose({ port: 4000, ttlMs: 60_000 }, op);
  await service.expose({ port: 4001, owner: 'app:web' }, op);
  state.t += 61_000;
  await service.sweepExpired();
  await service.closeForApp('web');
  assert.equal(ledger.get(4000).state, 'close_pending');
  assert.equal(ledger.get(4000).closeRequestedBy, 'system:ttl');
  assert.equal(ledger.get(4001).closeRequestedBy, 'system:app-stop:web');
  state.report = natReport({ availability: { portproxy: true }, portproxy: [] });
  await service.reconcile();
  assert.deepEqual(ledger.history().map((e) => e.closedBy).sort(), ['system:app-stop:web', 'system:ttl']);
});

test('executor-backed close still closes immediately', async () => {
  const { service, ledger } = setup({ executor: fakeExecutor() });
  await service.expose({ port: 4000 }, op);
  const r = await service.close(4000, op);
  assert.equal(r.closeState, 'closed');
  assert.equal(ledger.open().length, 0);
});

test('manual backend: commands are scoped, never Public, and the state is pending_manual', async () => {
  const { service, ledger } = setup();
  const r = await service.expose({ port: 4000 }, op);
  assert.equal(r.entry.state, 'pending_manual');
  assert.equal(ledger.get(4000).state, 'pending_manual');
  const fw = r.commands.find((c) => /New-NetFirewallRule/.test(c));
  assert.match(fw, /-Protocol TCP -LocalPort 4000/);
  assert.match(fw, /-Profile Private,Domain/);
  assert.match(fw, /-RemoteAddress LocalSubnet/);
  assert.doesNotMatch(r.commands.join('\n'), /Public/);
  assert.match(r.commands[0], /connectaddress=172\.20\.0\.2/);
});

test('mirrored: per-port Hyper-V rule is scoped; the broad switch is only an alternative flagged broader', async () => {
  const { service } = setup({ report: natReport({ networkingMode: 'mirrored' }) });
  const r = await service.expose({ port: 4000 }, op);
  assert.equal(r.entry.backend, 'wsl-mirrored');
  assert.equal(r.entry.state, 'pending_manual');
  assert.match(r.commands.join('\n'), /-Profiles Private,Domain -RemoteAddresses LocalSubnet/);
  assert.doesNotMatch(r.commands.join('\n'), /DefaultInboundAction|Public/);
  assert.equal(r.alternatives[0].broader, true);
  assert.match(r.alternatives[0].command, /DefaultInboundAction Allow/);
});

test('linux backend: nothing without a firewall, a command with ufw', async () => {
  const none = setup({ report: { platform: 'linux', listeners: [] }, executor: { detectFirewall: async () => null } });
  assert.equal((await none.service.expose({ port: 4000 }, op)).entry.state, 'active');
  const ufw = setup({ report: { platform: 'linux', listeners: [] }, executor: { detectFirewall: async () => 'ufw' } });
  const r = await ufw.service.expose({ port: 4000 }, op);
  assert.equal(r.entry.state, 'pending_manual');
  assert.match(r.commands[0], /ufw allow/);
});

test('backend selection follows the report and honours the override', () => {
  assert.equal(selectBackendKind(natReport()), 'wsl-nat');
  assert.equal(selectBackendKind(natReport({ networkingMode: 'mirrored' })), 'wsl-mirrored');
  assert.equal(selectBackendKind(natReport({ networkingMode: 'virtioproxy' })), 'manual');
  assert.equal(selectBackendKind({ platform: 'linux' }), 'linux');
  assert.equal(selectBackendKind({ platform: 'macos' }), 'manual');
  assert.equal(selectBackendKind({ platform: 'linux' }, 'manual'), 'manual');
  assert.equal(createBackend('manual').kind, 'manual');
});

test('duplicate exposure of a port is rejected', async () => {
  const { service } = setup();
  await service.expose({ port: 4000 }, op);
  assert.equal((await service.expose({ port: 4000 }, op)).error, 'already-exposed');
});

test('an expired or drifted exposure is superseded by a new one; a live one is not', async () => {
  const { service, ledger, state } = setup({ executor: fakeExecutor() });
  const first = { kind: 'agent', chatId: 'first' };
  const second = { kind: 'agent', chatId: 'second' };
  await service.expose({ port: 4000, ttlMs: 60_000 }, first, { consented: true });
  const refused = await service.expose({ port: 4000 }, second, { consented: true });
  assert.equal(refused.error, 'already-exposed');
  assert.equal(refused.exposure.owner, 'chat:first');

  // Drift: the rule is gone, so the entry serves nobody.
  ledger.patch(4000, { state: 'drift' });
  const drifted = await service.expose({ port: 4000, reason: 'again' }, second, { consented: true });
  assert.equal(drifted.ok, true);
  assert.equal(drifted.superseded.owner, 'chat:first');
  assert.equal(ledger.get(4000).owner, 'chat:second');
  assert.equal(ledger.get(4000).state, 'active');
  const audit = ledger.history().find((e) => e.owner === 'chat:first');
  assert.equal(audit.closeReason, 'superseded');
  assert.equal(audit.closedBy, 'chat:second');

  // Expired but still open (for example its close failed): taken over as well.
  state.t = Date.parse(ledger.get(4000).expiresAt) + 1;
  const expired = await service.expose({ port: 4000 }, first, { consented: true });
  assert.equal(expired.ok, true);
  assert.equal(ledger.get(4000).owner, 'chat:first');
  assert.equal(ledger.open().length, 1);

  // A pending manual close is never taken over.
  ledger.patch(4000, { state: 'close_pending' });
  state.t = Date.parse(ledger.get(4000).expiresAt) + 1;
  assert.equal((await service.expose({ port: 4000 }, second, { consented: true })).error, 'already-exposed');
});

test('the same owner retries its pending_manual entry after a helper failure; others cannot', async () => {
  const exec = fakeExecutor();
  const run = exec.run;
  let error = 'no_user_session';
  exec.run = async (operation) => {
    if (error) { exec.calls.push(operation); return { ok: false, error }; }
    return run(operation);
  };
  const { service, ledger } = setup({ executor: exec, report: natReport() });
  const actor = { kind: 'agent', chatId: 'first' };
  const failed = await service.expose({ port: 4000 }, actor, { consented: true });
  assert.equal(failed.entry.state, 'pending_manual');
  assert.equal(failed.entry.lastError, 'no_user_session');
  assert.equal((await service.expose({ port: 4000 }, { kind: 'agent', chatId: 'other' }, { consented: true })).error, 'already-exposed');

  error = null;
  const retried = await service.expose({ port: 4000 }, actor, { consented: true });
  assert.equal(retried.ok, true);
  assert.equal(retried.superseded.state, 'pending_manual');
  const entry = ledger.get(4000);
  assert.equal(entry.state, 'active');
  assert.equal(entry.lastError, undefined);
  assert.equal(ledger.open().length, 1);
  assert.equal(ledger.history().find((e) => e.closeReason === 'superseded').owner, 'chat:first');

  // A pending_manual entry without lastError waits for the operator: no retry.
  const manual = setup();
  await manual.service.expose({ port: 4000 }, op);
  assert.equal(manual.ledger.get(4000).lastError, undefined);
  assert.equal((await manual.service.expose({ port: 4000 }, op)).error, 'already-exposed');
});

test('ledger persists across instances', async () => {
  const file = nextFile();
  const a = createExposureLedger({ file });
  a.put({ port: 4000, backend: 'manual', owner: 'user', createdBy: 'user', reason: '', createdAt: 'x', state: 'active' });
  assert.equal(createExposureLedger({ file }).get(4000).owner, 'user');
});

async function withServer(service, fn) {
  assert.equal(auth.setPassword('test-password-for-exposure').ok, true);
  const token = auth.createSession();
  const headers = {
    cookie: `cr_session=${encodeURIComponent(token)}`,
    [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token),
    'content-type': 'application/json',
  };
  const app = express();
  app.use(express.json());
  registerPortExposureRoutes(app, { service });
  const server = app.listen(0);
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, headers);
  } finally { server.close(); }
}

test('REST: requires auth, enforces blocks server-side, operator can close', async () => {
  const { service } = setup({ executor: fakeExecutor() });
  await withServer(service, async (base, headers) => {
    assert.equal((await fetch(`${base}/api/port-exposures`)).status, 401);
    const blocked = await fetch(`${base}/api/port-exposures`, { method: 'POST', headers, body: JSON.stringify({ port: 9222 }) });
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).error, 'port-denylisted');
    const ok = await fetch(`${base}/api/port-exposures`, { method: 'POST', headers, body: JSON.stringify({ port: 4000, reason: 'demo' }) });
    assert.equal(ok.status, 200);
    const list = await (await fetch(`${base}/api/port-exposures`, { headers })).json();
    assert.equal(list.exposures[0].port, 4000);
    assert.equal(list.policy.agentMode, 'ask');
    const missing = await fetch(`${base}/api/port-exposures/5555`, { method: 'DELETE', headers });
    assert.equal(missing.status, 404);
    const del = await fetch(`${base}/api/port-exposures/4000`, { method: 'DELETE', headers });
    assert.equal(del.status, 200);
  });
});

test('WSL: a port in a Windows-reserved range is refused with a suggested free port', async () => {
  const { service } = setup({
    executor: fakeExecutor(),
    report: natReport({ excludedPorts: [{ start: 9844, end: 9943, administered: false }, { start: 9944, end: 9950, administered: false }] }),
  });
  const res = await service.expose({ port: 9876 }, op);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'port-reserved-windows');
  assert.deepEqual(res.reservedRange, { start: 9844, end: 9943 });
  assert.equal(res.suggestedPort, 9951);
  assert.equal((await service.precheck(9876)).error, 'port-reserved-windows');
  assert.equal(await service.precheck(9951), null);
});

test('reserved ranges are ignored outside WSL', async () => {
  const { service } = setup({ report: { platform: 'linux', listeners: [], portproxy: [], excludedPorts: [{ start: 9844, end: 9943 }] } });
  assert.equal(await service.precheck(9876), null);
});

/** Setup with an injectable LAN prober; `answers` is consumed per probe call. */
function setupProbed(answers, report = natReport()) {
  const calls = [];
  const events = [];
  const queue = [...answers];
  const state = { report, t: Date.parse('2026-01-01T00:00:00Z') };
  const ledger = createExposureLedger({ file: nextFile() });
  const service = createPortExposureService({
    ledger,
    getPolicy: () => normalizePortExposurePolicy({}),
    getReport: async () => state.report,
    executor: fakeExecutor(),
    now: () => state.t,
    sleep: async () => {},
    probeLan: async (port) => { calls.push(port); return queue.length > 1 ? queue.shift() : queue[0]; },
    broadcast: (event) => events.push(event),
  });
  return { service, ledger, calls, state, events };
}

test('an active WSL exposure is probed: a refused LAN address is recorded as unreachable after retries', async () => {
  const { service, calls } = setupProbed([{ ok: false, error: 'ECONNREFUSED' }]);
  const res = await service.expose({ port: 3999 }, op);
  assert.equal(res.ok, true);
  assert.equal(res.entry.state, 'active');
  assert.equal(res.entry.reachability.state, 'unreachable');
  assert.equal(res.entry.reachability.error, 'ECONNREFUSED');
  assert.equal(calls.length, 3);
});

test('a probe that succeeds on retry records reachable; the periodic tick re-probes', async () => {
  const { service, ledger, calls } = setupProbed([{ ok: false, error: 'ECONNREFUSED' }, { ok: true }, { ok: true }, { ok: false, error: 'ETIMEDOUT' }]);
  const res = await service.expose({ port: 3999 }, op);
  assert.equal(res.entry.reachability.state, 'reachable');
  assert.equal(calls.length, 2);
  await service.tick();
  assert.equal(ledger.get(3999).reachability.state, 'reachable');
  const checked = await service.checkReachability(3999);
  assert.equal(checked.reachability.state, 'unreachable');
  assert.equal(await service.checkReachability(4001), null);
});

test('a Public Windows network turns a successful local probe into unreachable', async () => {
  const { service, state, ledger } = setupProbed([{ ok: true }]);
  state.report = { ...state.report, lanProfile: { category: 'Public', interfaceAlias: 'Wi-Fi' } };
  const res = await service.expose({ port: 3999 }, op);
  assert.equal(res.entry.state, 'active');
  assert.equal(res.entry.reachability.state, 'unreachable');
  assert.equal(res.entry.reachability.error, 'network-profile-public');
  state.report = { ...state.report, lanProfile: { category: 'Private', interfaceAlias: 'Wi-Fi' } };
  assert.equal((await service.checkReachability(3999)).reachability.state, 'reachable');
  assert.equal(ledger.get(3999).reachability.error, undefined);
});

test('no LAN host: reachability is unknown, never unreachable', async () => {
  const { service } = setupProbed([{ ok: false, skipped: 'lan-host-unknown' }]);
  const res = await service.expose({ port: 3999 }, op);
  assert.equal(res.entry.reachability.state, 'unknown');
});

test('non-WSL backends and pending entries are not probed', async () => {
  const calls = [];
  const ledger = createExposureLedger({ file: nextFile() });
  const service = createPortExposureService({
    ledger,
    getPolicy: () => normalizePortExposurePolicy({}),
    getReport: async () => ({ platform: 'linux', listeners: [], portproxy: [] }),
    executor: { async detectFirewall() { return null; } },
    probeLan: async (port) => { calls.push(port); return { ok: false, error: 'x' }; },
  });
  const res = await service.expose({ port: 3999 }, op);
  assert.equal(res.entry.state, 'active');
  assert.equal(res.entry.reachability, undefined);
  assert.equal(calls.length, 0);
});

test('a port with no WSL listener is not probed and is reported unknown, not unreachable', async () => {
  const { service, calls } = setupProbed([{ ok: false, error: 'ECONNREFUSED' }],
    natReport({ availability: { listeners: true }, listeners: [{ address: '0.0.0.0', port: 4000 }] }));
  const res = await service.expose({ port: 3999 }, op);
  assert.equal(res.entry.reachability.state, 'unknown');
  assert.equal(res.entry.reachability.error, 'not-listening');
  assert.equal(calls.length, 0);
});

test('reachability is written and broadcast only when the outcome changes, and cleared when the entry leaves active', async () => {
  const { service, ledger, events } = setupProbed([{ ok: true }]);
  await service.expose({ port: 3999 }, op);
  const first = ledger.get(3999).reachability;
  const reachabilityEvents = () => events.filter((e) => e.reason === 'reachability').length;
  assert.equal(reachabilityEvents(), 1);
  await service.tick();
  await service.checkReachability(3999);
  assert.deepEqual(ledger.get(3999).reachability, first, 'unchanged outcome keeps the stored entry');
  assert.equal(reachabilityEvents(), 1);
  ledger.patch(3999, { state: 'drift' });
  await service.checkReachability(3999);
  assert.equal(ledger.get(3999).reachability, undefined);
});

test('suggestFreePort skips reserved ranges, the denylist and taken ports', async () => {
  const { suggestFreePort } = await import('../lib/port-exposure/service.js');
  const policy = normalizePortExposurePolicy({});
  const ranges = [{ start: 9844, end: 9943 }];
  assert.equal(suggestFreePort(9876, policy, ranges), 9944);
  assert.equal(suggestFreePort(9876, policy, ranges, new Set([9944, 9945])), 9946);
  assert.equal(suggestFreePort(policy.range.max, policy, ranges), null);
});

test('lan-probe: connects to a listening port, reports a refusal, and skips without a host', async () => {
  const net = await import('node:net');
  const { probeTcp, createLanProber } = await import('../lib/port-exposure/lan-probe.js');
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  try {
    assert.deepEqual(await probeTcp({ host: '127.0.0.1', port }), { ok: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  // Refusal is simulated: a closed loopback port can still answer under WSL mirrored networking.
  const { EventEmitter } = await import('node:events');
  const refusingConnect = () => {
    const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
    setImmediate(() => socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })));
    return /** @type {any} */ (socket);
  };
  const refused = await probeTcp({ host: '127.0.0.1', port, connect: refusingConnect });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'ECONNREFUSED');
  assert.deepEqual(await createLanProber({ getHost: () => null })(port), { ok: false, skipped: 'lan-host-unknown' });
});

test('nat: a helper that forwards to another WSL address than Cretli sees never becomes active', async () => {
  const exec = fakeExecutor();
  const run = exec.run;
  let target = '172.20.0.9';
  exec.run = async (operation) => {
    const result = await run(operation);
    return operation.op === 'portproxy-add' ? { ...result, targetIp: target } : result;
  };
  const { service, ledger } = setup({ executor: exec });
  const res = await service.expose({ port: 4000 }, op);
  assert.equal(res.entry.state, 'pending_manual');
  assert.equal(res.entry.lastError, 'wsl-ip-mismatch');
  target = '172.20.0.2';
  await service.reconcile();
  assert.equal(ledger.get(4000).state, 'active', 'a retry with the matching target recovers');
  assert.equal(ledger.get(4000).lastError, undefined);
});
