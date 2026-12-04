/**
 * Server snapshot collector (stage 4b) with a scripted runner: exact argv and
 * temporary config (direct and through a bastion, audit key on every hop),
 * timeout, output limit, bad JSON, unsupported schemaVersion, host-key-unknown
 * without connecting, result classification and the `audit` pool.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeKey, layout, stubProjectStore } from './projects-ssh-helpers.js';
import {
  COLLECT_MAX_BYTES, COLLECT_TIMEOUT_MS, classifyCollectorFailure, createServerCollector,
} from '../lib/servers/collector.js';
import { createSnapshotStore } from '../lib/servers/snapshot-store.js';
import { createAuditRateLimiter } from '../lib/projects/ssh-match.js';

const fixturesDir = new URL('./fixtures/', import.meta.url).pathname;
const snapshotText = fs.readFileSync(path.join(fixturesDir, 'servers/snapshot-debian12.json'), 'utf8');
const stderrFixture = (name) => fs.readFileSync(path.join(fixturesDir, name), 'utf8');

const HOSTS = [
  { id: 'web', alias: 'web', hostname: 'web.example.com', port: 22, user: 'deploy' },
  { id: 'bas', alias: 'bas', hostname: 'bastion.example.com', port: 2222, user: 'ops', egressAddress: '10.0.0.1' },
  { id: 'db', alias: 'db', hostname: 'db.internal', port: 22, user: 'deploy', jumpHostId: 'bas' },
];

/**
 * Scripted runner that records argv, runner options and the temporary config
 * (content, file and directory modes) at call time.
 * @param {(command: string, args: string[]) => any} [script]
 */
function scripted(script = () => ({ stdout: snapshotText })) {
  const calls = [];
  const runner = async (command, args, opts = {}) => {
    const call = { command, args: [...args], opts };
    if (command === 'ssh' && args[0] === '-F') {
      call.config = fs.readFileSync(args[1], 'utf8');
      call.configMode = fs.statSync(args[1]).mode & 0o777;
      call.dir = path.dirname(args[1]);
      call.dirMode = fs.statSync(call.dir).mode & 0o777;
    }
    calls.push(call);
    return { code: 0, stdout: '', stderr: '', ...(await script(command, args)) };
  };
  return { runner, calls, sshCalls: () => calls.filter((c) => c.command === 'ssh') };
}

/**
 * @param {{ script?: any, hosts?: any[], confirmed?: string[], limiter?: any }} [opts]
 */
function setup({ script, hosts = HOSTS, confirmed = ['web.example.com', '[bastion.example.com]:2222', 'db.internal'], limiter } = {}) {
  const dirs = layout();
  const identity = path.join(dirs.sshDir, 'cretli-audit-0123456789abcdef');
  fs.writeFileSync(identity, 'PRIVATE KEY PLACEHOLDER\n', { mode: 0o600 });
  const knownHosts = path.join(dirs.sshDir, 'cretli-known_hosts');
  const hostKey = fakeKey(9, '');
  fs.writeFileSync(knownHosts, confirmed.map((h) => `${h} ${hostKey.publicKey}\n`).join(''), { mode: 0o600 });
  const fake = scripted(script);
  const snapshotStore = createSnapshotStore({ dataDir: dirs.dataDir });
  const jumpReady = [];
  const collector = createServerCollector({
    projectStore: stubProjectStore(hosts),
    auditKey: { identityFile: () => identity },
    snapshotStore,
    onJumpReady: (bastion, target) => jumpReady.push([bastion.id, target.id]),
    homeDir: dirs.homeDir, dataDir: dirs.dataDir, tmpRoot: dirs.tmpRoot,
    runner: fake.runner,
    limiter: limiter || createAuditRateLimiter(),
  });
  return { dirs, identity, knownHosts, fake, collector, snapshotStore, jumpReady };
}

test('collector: direct host — exact argv, temporary config with the audit key, private files, saved snapshot', async (t) => {
  const s = setup();
  t.after(() => s.dirs.cleanup());
  const out = await s.collector.collect('web');
  assert.equal(out.result, 'ok');
  const [call] = s.fake.sshCalls();
  assert.equal(s.fake.calls.length, 1, 'one ssh call, nothing else');
  assert.equal(call.args[0], '-F');
  assert.deepEqual(call.args.slice(2), ['--', 'web', 'snapshot']);
  assert.equal(call.opts.timeoutMs, COLLECT_TIMEOUT_MS);
  assert.equal(call.configMode, 0o600);
  assert.equal(call.dirMode, 0o700);
  assert.equal(call.config, [
    'Host web',
    '  HostName web.example.com',
    '  User cretli-audit',
    '  Port 22',
    `  IdentityFile ${s.identity}`,
    '  IdentitiesOnly yes',
    '  PreferredAuthentications publickey',
    '  BatchMode yes',
    '  StrictHostKeyChecking yes',
    `  UserKnownHostsFile ${s.knownHosts}`,
    '  ConnectTimeout 5',
    '  ConnectionAttempts 1',
    '',
  ].join('\n'));
  assert.equal(fs.existsSync(call.dir), false, 'temporary directory removed');
  const latest = s.snapshotStore.latest('web');
  assert.equal(latest.snapshot.os.id, 'debian');
  assert.equal(latest.caller, 'manual');
  assert.equal(latest.via, null);
  assert.deepEqual(s.jumpReady, []);
});

test('collector: through a bastion — audit key on both hops, IdentitiesOnly, no other IdentityFile', async (t) => {
  const s = setup();
  t.after(() => s.dirs.cleanup());
  const out = await s.collector.collect('db');
  assert.equal(out.result, 'ok');
  const [call] = s.fake.sshCalls();
  assert.deepEqual(call.args.slice(2), ['--', 'db', 'snapshot']);
  const block = (alias, hostname, port, extra = []) => [
    `Host ${alias}`, `  HostName ${hostname}`, '  User cretli-audit', `  Port ${port}`,
    `  IdentityFile ${s.identity}`, '  IdentitiesOnly yes', '  PreferredAuthentications publickey', '  BatchMode yes',
    '  StrictHostKeyChecking yes', `  UserKnownHostsFile ${s.knownHosts}`, '  ConnectTimeout 5', '  ConnectionAttempts 1', ...extra,
  ].join('\n');
  assert.equal(call.config, `${block('bas', 'bastion.example.com', 2222)}\n\n${block('db', 'db.internal', 22, ['  ProxyJump bas'])}\n`);
  const identityLines = call.config.split('\n').filter((l) => /IdentityFile/i.test(l));
  assert.deepEqual(identityLines, [`  IdentityFile ${s.identity}`, `  IdentityFile ${s.identity}`]);
  assert.equal(call.config.split('\n').filter((l) => l === '  IdentitiesOnly yes').length, 2);
  assert.ok(!/User (deploy|ops)/.test(call.config), 'never the human login');
  assert.deepEqual(s.jumpReady, [['bas', 'db']], 'bastion marked audit-jump-ready after success');
  assert.deepEqual(s.snapshotStore.latest('db').via, { bastionHostId: 'bas' });
});

test('collector logs: through a bastion — checks both keys and charges both endpoints', async (t) => {
  const limiter = createAuditRateLimiter();
  const s = setup({ limiter, script: () => ({ stdout: 'journal output' }) });
  t.after(() => s.dirs.cleanup());
  const result = await s.collector.runVerb('db', 'logs', ['auth', '24h', '20'], { caller: 'agent' });
  assert.equal(result.result, 'ok');
  const [call] = s.fake.sshCalls();
  assert.deepEqual(call.args.slice(2), ['--', 'db', 'logs', 'auth', '24h', '20']);
  assert.match(call.config, /Host bas[\s\S]*Host db[\s\S]*ProxyJump bas/);
  assert.equal(limiter.count('bastion.example.com:2222'), 1);
  assert.equal(limiter.count('db.internal:22'), 1);
  for (let i = 0; i < 5; i += 1) limiter.take([{ endpoint: 'bastion.example.com:2222', hop: 'bastion' }], { caller: 'schedule' });
  assert.equal((await s.collector.runVerb('db', 'logs', ['auth', '24h', '20'], { caller: 'agent' })).result, 'rate-limited');
  assert.equal(s.fake.sshCalls().length, 1, 'rate refusal happens before SSH');
});

test('collector: unconfirmed host key → host-key-unknown without connecting', async (t) => {
  const direct = setup({ confirmed: [] });
  t.after(() => direct.dirs.cleanup());
  assert.deepEqual(await direct.collector.collect('web'), { result: 'host-key-unknown', hop: 'target', endpoint: 'web.example.com:22' });
  assert.equal(direct.fake.calls.length, 0);

  const viaBastion = setup({ confirmed: ['db.internal'] });
  t.after(() => viaBastion.dirs.cleanup());
  assert.deepEqual(await viaBastion.collector.collect('db'), { result: 'host-key-unknown', hop: 'bastion', endpoint: 'bastion.example.com:2222' });
  const targetOnly = setup({ confirmed: ['[bastion.example.com]:2222'] });
  t.after(() => targetOnly.dirs.cleanup());
  assert.equal((await targetOnly.collector.collect('db')).hop, 'target');
  assert.equal(viaBastion.fake.calls.length + targetOnly.fake.calls.length, 0);
  assert.equal(viaBastion.collector.limiter.count('bastion.example.com:2222'), 0, 'nothing counted');
});

test('collector: timeout, output limit, bad JSON and unsupported schemaVersion', async (t) => {
  const cases = [
    [{ code: null, timedOut: true, stdout: '' }, 'timeout'],
    [{ stdout: 'x'.repeat(COLLECT_MAX_BYTES + 1) }, 'output-too-large'],
    [{ code: null, error: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: '' }, 'output-too-large'],
    [{ stdout: '{"schemaVersion":1,' }, 'invalid-json'],
    [{ stdout: '[1,2]' }, 'invalid-json'],
    [{ stdout: JSON.stringify({ ...JSON.parse(snapshotText), schemaVersion: 99 }) }, 'unsupported-schema'],
    [{ stdout: JSON.stringify({ ...JSON.parse(snapshotText), kernel: 7 }) }, 'schema-invalid'],
  ];
  for (const [reply, expected] of cases) {
    const s = setup({ script: () => reply });
    t.after(() => s.dirs.cleanup());
    const out = await s.collector.collect('web');
    assert.equal(out.result, expected, JSON.stringify(reply).slice(0, 80));
    assert.equal(s.fake.sshCalls().length, 1, 'never retried');
    assert.equal(s.snapshotStore.latest('web'), null, 'nothing stored');
    if (expected === 'unsupported-schema') assert.equal(out.detail, '99');
    if (expected === 'schema-invalid') {
      assert.match(out.detail, /\/kernel type/);
      assert.ok(!out.detail.includes('7'), 'paths only, no values');
    }
  }
});

test('collector: bastion auth refusal → jump-needs-audit-key, channel refusal → jump-target-not-permitted, target refusal → target-auth-denied; no retry', async (t) => {
  const cases = [
    ['ssh-stderr/via-bastion-denied.txt', 'db', 'jump-needs-audit-key', 'bastion'],
    ['servers/ssh-stderr/via-bastion-prohibited.txt', 'db', 'jump-target-not-permitted', 'bastion'],
    ['servers/ssh-stderr/via-bastion-open-failed.txt', 'db', 'jump-target-not-permitted', 'bastion'],
    ['ssh-stderr/via-target-denied.txt', 'db', 'target-auth-denied', 'target'],
    ['ssh-stderr/direct-denied.txt', 'web', 'target-auth-denied', 'target'],
    ['ssh-stderr/via-target-refused.txt', 'db', 'error', 'target'],
    ['ssh-stderr/direct-changed.txt', 'web', 'host-key-changed', 'target'],
  ];
  for (const [file, hostId, result, hop] of cases) {
    const stderr = stderrFixture(file)
      .replace(/127\.0\.0\.1/g, 'bastion.example.com').replace(/localhost/g, 'db.internal');
    const hosts = hostId === 'web'
      ? [{ ...HOSTS[0], hostname: '127.0.0.1' }]
      : HOSTS;
    const confirmed = hostId === 'web' ? ['127.0.0.1'] : undefined;
    const s = setup({ hosts, confirmed, script: () => ({ code: 255, stderr: hostId === 'web' ? stderrFixture(file) : stderr }) });
    t.after(() => s.dirs.cleanup());
    const out = await s.collector.collect(hostId);
    assert.equal(out.result, result, file);
    assert.equal(out.hop, hop, file);
    assert.equal(s.fake.calls.length, 1, `${file}: one attempt, no other key or retry`);
    assert.deepEqual(s.jumpReady, []);
  }
});

test('collector: classification needs a bastion for jump-target-not-permitted; connect failures stay target errors', () => {
  const hops = { targetHostname: 'db.internal', bastionHostname: 'bastion.example.com' };
  const prohibited = stderrFixture('servers/ssh-stderr/via-bastion-prohibited.txt');
  assert.equal(classifyCollectorFailure({ code: 255, stderr: prohibited }, hops).result, 'jump-target-not-permitted');
  assert.notEqual(classifyCollectorFailure({ code: 255, stderr: prohibited }, { targetHostname: 'db.internal' }).result, 'jump-target-not-permitted');
  assert.equal(classifyCollectorFailure({ code: 255, stderr: stderrFixture('ssh-stderr/via-target-refused.txt') }, hops).result, 'error');
});

test('collector: audit pool — 7th connection in an hour is rate-limited without ssh; a bastion hop counts for both endpoints', async (t) => {
  let clock = Date.parse('2026-11-28T10:00:00Z');
  const limiter = createAuditRateLimiter({ now: () => clock });
  const s = setup({ limiter });
  t.after(() => s.dirs.cleanup());
  for (let i = 0; i < 6; i += 1) assert.equal((await s.collector.collect('web')).result, 'ok');
  assert.deepEqual(await s.collector.collect('web'), { result: 'rate-limited', hop: 'target', endpoint: 'web.example.com:22', retryAfterMs: 60 * 60 * 1000 });
  assert.equal(s.fake.sshCalls().length, 6, 'the 7th call never reached ssh');
  clock += 60 * 60 * 1000 + 1;
  assert.equal((await s.collector.collect('web')).result, 'ok', 'window slides');

  // Through the bastion: both endpoints are charged.
  const before = s.fake.sshCalls().length;
  assert.equal((await s.collector.collect('db')).result, 'ok');
  assert.equal(limiter.count('db.internal:22'), 1);
  assert.equal(limiter.count('bastion.example.com:2222'), 1);
  // Exhaust the bastion: the target behind it is refused without ssh.
  for (let i = 0; i < 5; i += 1) limiter.take([{ endpoint: 'bastion.example.com:2222', hop: 'bastion' }], { caller: 'schedule' });
  assert.deepEqual(await s.collector.collect('db'), { result: 'rate-limited', hop: 'bastion', endpoint: 'bastion.example.com:2222', retryAfterMs: 60 * 60 * 1000 });
  assert.equal(s.fake.sshCalls().length, before + 1);
});

test('audit pool: agents may use at most 4 of 6; the 5th agent call is refused while a manual refresh still works', async (t) => {
  const limiter = createAuditRateLimiter();
  const ep = [{ endpoint: 'web.example.com:22', hop: 'target' }];
  for (let i = 0; i < 4; i += 1) assert.equal(limiter.take(ep, { caller: 'agent' }).ok, true);
  assert.equal(limiter.take(ep, { caller: 'agent' }).ok, false, '5th agent call');
  assert.equal(limiter.take(ep, { caller: 'manual' }).ok, true, 'manual refresh still works');
  assert.equal(limiter.take(ep, { caller: 'schedule' }).ok, true);
  assert.equal(limiter.take(ep, { caller: 'manual' }).ok, false, '7th connection');
  assert.throws(() => limiter.take(ep, { caller: 'root' }), /projectInvalid/);

  // Through the collector: agent calls are counted the same way.
  const s = setup({ limiter: createAuditRateLimiter() });
  t.after(() => s.dirs.cleanup());
  for (let i = 0; i < 4; i += 1) assert.equal((await s.collector.collect('web', { caller: 'agent' })).result, 'ok');
  assert.equal((await s.collector.collect('web', { caller: 'agent' })).result, 'rate-limited');
  assert.equal((await s.collector.collect('web', { caller: 'manual' })).result, 'ok');
  assert.equal(s.fake.sshCalls().length, 5);
});

test('collector: never opens the audit private key (fs spy) and refuses unsafe registry values', async (t) => {
  const s = setup();
  t.after(() => s.dirs.cleanup());
  const touched = [];
  const originals = {};
  for (const name of ['readFileSync', 'openSync', 'createReadStream', 'readFile', 'open']) {
    originals[name] = fs[name];
    fs[name] = function spy(file, ...rest) {
      if (String(file) === s.identity) touched.push(name);
      return originals[name].call(this, file, ...rest);
    };
  }
  const promiseRead = fs.promises.readFile;
  fs.promises.readFile = async (file, ...rest) => { if (String(file) === s.identity) touched.push('promises.readFile'); return promiseRead(file, ...rest); };
  try {
    assert.equal((await s.collector.collect('db')).result, 'ok');
  } finally {
    Object.assign(fs, originals);
    fs.promises.readFile = promiseRead;
  }
  assert.deepEqual(touched, []);

  const bad = setup({ hosts: [{ id: 'x', alias: '-oProxyCommand=evil', hostname: 'h', port: 22 }] });
  t.after(() => bad.dirs.cleanup());
  await assert.rejects(bad.collector.collect('x'), /sshUnsafeValue/);
  await assert.rejects(bad.collector.collect('nope'), /sshHostUnknown/);
  assert.equal(bad.fake.calls.length, 0);
});
