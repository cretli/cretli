/**
 * Key ↔ host match test with a fake runner (no network): exact argv and
 * temporary config content, temporary file lifecycle, input rejection, rate
 * limits, agent key selection and host-key handling.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSshMatchService, createEndpointRateLimiter } from '../lib/projects/ssh-match.js';
import { createSshKeyStore, cretliKeyFileName } from '../lib/projects/ssh-keys.js';
import { assertSafeSshValue } from '../lib/projects/ssh-tmp-config.js';
import { classifySshOutcome } from '../lib/projects/ssh-match-classify.js';
import { LIMITS, ProjectStoreError } from '../lib/projects/validate.js';
import { fakeKey, fakeRunner, keygenListing, layout, stubProjectStore } from './projects-ssh-helpers.js';

const INSTANCE = 'devbox';
const FIXTURES = new URL('./fixtures/ssh-stderr/', import.meta.url);
/** @param {string} name */
const fixture = (name) => fs.readFileSync(new URL(name, FIXTURES), 'utf8');

const web = { id: 'web', alias: 'web', hostname: 'web.example.com', port: 22, user: 'deploy', keyRefs: [], hostKeyFingerprints: [] };
const bastion = { id: 'bastion', alias: 'jump', hostname: 'jump.example.com', port: 2200, user: 'ops', keyRefs: [], hostKeyFingerprints: [] };
const app = { id: 'app', alias: 'app', hostname: '10.0.0.5', port: 22, user: 'deploy', jumpHostId: 'bastion', keyRefs: [], hostKeyFingerprints: [] };
const app2 = { id: 'app2', alias: 'app2', hostname: '10.0.0.6', port: 22, user: 'deploy', jumpHostId: 'bastion', keyRefs: [], hostKeyFingerprints: [] };
const HOST_KEY = fakeKey(900, '');

/** Strict per-hop block as the service must render it. */
function block({ alias, hostname, user, port, identity, knownHosts, proxyJump = '', probe = false }) {
  return [
    `Host ${alias}`,
    `  HostName ${hostname}`,
    `  User ${user}`,
    `  Port ${port}`,
    `  IdentityFile ${identity}`,
    '  IdentitiesOnly yes',
    `  PreferredAuthentications ${probe ? 'none' : 'publickey'}`,
    '  BatchMode yes',
    `  StrictHostKeyChecking ${probe ? 'accept-new' : 'yes'}`,
    `  UserKnownHostsFile ${knownHosts}`,
    '  ConnectTimeout 5',
    '  ConnectionAttempts 1',
    ...(proxyJump ? [`  ProxyJump ${proxyJump}`] : []),
  ].join('\n');
}

/**
 * @param {{ hosts?: any[], keys?: any[], confirmed?: string[], script?: any, limiter?: any }} [opts]
 */
function setup({ hosts = [web, bastion, app, app2], keys = [], confirmed = ['web.example.com', '[jump.example.com]:2200', '10.0.0.5', '10.0.0.6'], script, limiter } = {}) {
  const dirs = layout();
  createSshKeyStore({ dataDir: dirs.dataDir }).merge(INSTANCE, keys, '2026-11-28T10:00:00.000Z');
  if (confirmed.length) {
    fs.writeFileSync(path.join(dirs.sshDir, 'cretli-known_hosts'), confirmed.map((h) => `${h} ${HOST_KEY.publicKey}\n`).join(''), { mode: 0o600 });
  }
  const fake = fakeRunner(script);
  const projectStore = stubProjectStore(hosts);
  const service = createSshMatchService({
    projectStore, homeDir: dirs.homeDir, dataDir: dirs.dataDir, tmpRoot: dirs.tmpRoot, runner: fake.runner, instance: INSTANCE,
    ...(limiter ? { limiter } : {}),
  });
  const knownHosts = path.join(dirs.sshDir, 'cretli-known_hosts');
  return { ...dirs, ...fake, projectStore, service, knownHosts };
}

/** @param {ReturnType<typeof fakeKey>} key @param {string} file */
function fileKey(key, file) {
  return { fingerprint: key.fingerprint, type: 'ED25519', bits: 256, comment: key.comment, publicKey: key.publicKey, location: { kind: 'file', path: file } };
}
/** @param {ReturnType<typeof fakeKey>} key @param {string} [kind] */
function agentKey(key, kind = 'agent') {
  return { fingerprint: key.fingerprint, type: 'ED25519', bits: 256, comment: key.comment, publicKey: key.publicKey, location: { kind } };
}

/** @param {any[]} keys */
const agentListing = (keys) => ({ code: keys.length ? 0 : 1, stdout: keys.map((k) => `${k.line}\n`).join(''), stderr: keys.length ? '' : 'The agent has no identities.\n' });

test('direct file key: exact argv, exact temporary config, 0o600 file in 0o700 dir, removed afterwards', async (t) => {
  const key = fakeKey(1, 'laptop');
  const env = setup({ keys: [] });
  t.after(env.cleanup);
  const privatePath = path.join(env.sshDir, 'id_ed25519');
  createSshKeyStore({ dataDir: env.dataDir }).merge(INSTANCE, [fileKey(key, privatePath)], '2026-11-28T10:00:00.000Z');
  const result = await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint });
  assert.equal(result.result, 'matched');

  assert.deepEqual(env.calls.map((c) => [c.command, ...c.args]).slice(0, 2), [
    ['ssh-add', '-L'],
    ['ssh-keygen', '-y', '-P', '', '-f', privatePath],
  ]);
  const ssh = env.calls[2];
  assert.deepEqual([ssh.command, ...ssh.args], ['ssh', '-F', ssh.configPath, '--', 'web', 'true']);
  assert.equal(ssh.config, `${block({ alias: 'web', hostname: 'web.example.com', user: 'deploy', port: 22, identity: privatePath, knownHosts: env.knownHosts })}\n`);
  assert.equal(ssh.configMode, 0o600);
  assert.equal(ssh.dirMode, 0o700);
  assert.ok(ssh.configPath.startsWith(env.tmpRoot));
  assert.equal(fs.existsSync(ssh.dir), false, 'temporary dir removed');
  assert.deepEqual(fs.readdirSync(env.tmpRoot), []);
  assert.deepEqual(env.projectStore.recorded.matches.map((m) => [m.hostId, m.fingerprint]), [['web', key.fingerprint]]);
});

test('encrypted file key without agent → needs-agent, ssh never runs', async (t) => {
  const key = fakeKey(2);
  const env = setup({ script: (cmd) => (cmd === 'ssh-keygen' ? { code: 255, stderr: 'Load key "x": incorrect passphrase supplied to decrypt private key\n' } : agentListing([])) });
  t.after(env.cleanup);
  createSshKeyStore({ dataDir: env.dataDir }).merge(INSTANCE, [fileKey(key, path.join(env.sshDir, 'id_enc'))], '2026-11-28T10:00:00.000Z');
  assert.deepEqual(await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint }), { result: 'needs-agent', hop: 'target' });
  assert.equal(env.networkCalls().length, 0);
});

test('direct agent key among many: only the chosen IdentityFile (cretli-keys/<hex>.pub) and IdentitiesOnly', async (t) => {
  const keys = [fakeKey(10, 'a'), fakeKey(11, 'b'), fakeKey(12, 'c')];
  const chosen = keys[1];
  const env = setup({ keys: keys.map((k) => agentKey(k, k === chosen ? 'bitwarden' : 'agent')), script: (cmd) => (cmd === 'ssh-add' ? agentListing(keys) : {}) });
  t.after(env.cleanup);
  const result = await env.service.testMatch({ hostId: 'web', keyFingerprint: chosen.fingerprint });
  assert.equal(result.result, 'matched');
  const identity = path.join(env.sshDir, 'cretli-keys', cretliKeyFileName(chosen.fingerprint));
  const ssh = env.calls.find((c) => c.command === 'ssh');
  assert.deepEqual([ssh.command, ...ssh.args], ['ssh', '-F', ssh.configPath, '--', 'web', 'true']);
  assert.equal(ssh.config, `${block({ alias: 'web', hostname: 'web.example.com', user: 'deploy', port: 22, identity, knownHosts: env.knownHosts })}\n`);
  assert.equal(ssh.config.match(/IdentityFile/g).length, 1);
  assert.equal(fs.readFileSync(identity, 'utf8'), `${chosen.publicKey}\n`);
  assert.equal(fs.statSync(identity).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(identity)).mode & 0o777, 0o700);
  assert.ok(!env.calls.some((c) => c.command === 'ssh-keygen'), 'no encryption probe for agent keys');
});

test('target behind a bastion: two full blocks, ProxyJump, one key per hop', async (t) => {
  const keys = [fakeKey(20, 'target-key'), fakeKey(21, 'bastion-key'), fakeKey(22, 'other')];
  const env = setup({ keys: keys.map((k) => agentKey(k)), script: (cmd) => (cmd === 'ssh-add' ? agentListing(keys) : {}) });
  t.after(env.cleanup);
  const result = await env.service.testMatch({ hostId: 'app', keyFingerprint: keys[0].fingerprint, bastionKeyFingerprint: keys[1].fingerprint });
  assert.equal(result.result, 'matched');
  const ssh = env.calls.find((c) => c.command === 'ssh');
  assert.deepEqual([ssh.command, ...ssh.args], ['ssh', '-F', ssh.configPath, '--', 'app', 'true']);
  const id = (k) => path.join(env.sshDir, 'cretli-keys', cretliKeyFileName(k.fingerprint));
  assert.equal(ssh.config, [
    block({ alias: 'jump', hostname: 'jump.example.com', user: 'ops', port: 2200, identity: id(keys[1]), knownHosts: env.knownHosts }),
    '',
    block({ alias: 'app', hostname: '10.0.0.5', user: 'deploy', port: 22, identity: id(keys[0]), knownHosts: env.knownHosts, proxyJump: 'jump' }),
    '',
  ].join('\n'));
  assert.ok(!ssh.config.includes(keys[2].fingerprint) && !ssh.config.includes(cretliKeyFileName(keys[2].fingerprint)));
  assert.deepEqual(env.projectStore.recorded.matches.map((m) => [m.hostId, m.fingerprint]), [['app', keys[0].fingerprint], ['bastion', keys[1].fingerprint]]);
  assert.deepEqual(fs.readdirSync(env.tmpRoot), []);
});

test('bastion without a chosen key → jump-needs-key without running anything', async (t) => {
  const key = fakeKey(30);
  const env = setup({ keys: [agentKey(key)] });
  t.after(env.cleanup);
  assert.deepEqual(await env.service.testMatch({ hostId: 'app', keyFingerprint: key.fingerprint }), { result: 'jump-needs-key', hop: 'bastion' });
  assert.equal(env.calls.length, 0);
});

test('temporary config is removed when the runner fails', async (t) => {
  const key = fakeKey(40);
  const env = setup({ keys: [agentKey(key)], script: (cmd) => (cmd === 'ssh' ? new Error('spawn failed') : agentListing([key])) });
  t.after(env.cleanup);
  await assert.rejects(env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint }), /spawn failed/);
  const ssh = env.calls.find((c) => c.command === 'ssh');
  assert.equal(ssh.configMode, 0o600);
  assert.equal(fs.existsSync(ssh.configPath), false);
  assert.deepEqual(fs.readdirSync(env.tmpRoot), []);
});

test('values with a leading -, whitespace, a newline, % or $ are rejected before anything runs', async () => {
  const key = fakeKey(50);
  const bad = [
    ['alias', '-oProxyCommand=touch'], ['hostname', '-oProxyCommand=x'], ['hostname', 'web example.com'],
    ['hostname', 'web\nProxyCommand x'], ['user', 'de%ploy'], ['alias', 'web%h'], ['user', 'a\tb'], ['user', 'de$ploy'], ['alias', 'web${HOME}'],
  ];
  for (const [field, value] of bad) {
    const env = setup({ hosts: [{ ...web, [field]: value }], keys: [agentKey(key)] });
    await assert.rejects(env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint }),
      (err) => err instanceof ProjectStoreError && err.code === 'sshUnsafeValue' && err.field === `target.${field}`, `${field}=${JSON.stringify(value)}`);
    assert.equal(env.calls.length, 0, `${field}: nothing ran`);
    env.cleanup();
  }
  // An unsafe key path is caught before any network call.
  for (const file of ['/home/u/.ssh/my key', '/home/u/.ssh/id_%u', '~/${HOME}/id', '$HOME/x', 'a$b', '-oProxyCommand=x']) {
    const env = setup({ keys: [fileKey(key, file)] });
    await assert.rejects(env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint }), (err) => err.code === 'sshUnsafeValue');
    assert.equal(env.networkCalls().length, 0);
    assert.ok(!env.calls.some((c) => c.args.includes(file)));
    env.cleanup();
  }
});

test('rate limit: 4th attempt per endpoint in 10 min is rate-limited without ssh; no automatic retry', async (t) => {
  const key = fakeKey(60);
  let clock = Date.parse('2026-11-28T10:00:00Z');
  const limiter = createEndpointRateLimiter({ now: () => clock });
  const env = setup({ keys: [agentKey(key)], limiter, script: (cmd) => (cmd === 'ssh' ? { code: 255, stderr: fixture('direct-denied.txt').replace(/127\.0\.0\.1/g, 'web.example.com') } : agentListing([key])) });
  t.after(env.cleanup);
  for (let i = 0; i < 3; i += 1) {
    const r = await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint });
    assert.deepEqual(r, { result: 'denied', hop: 'target' });
  }
  assert.equal(env.networkCalls().length, 3, 'one ssh call per attempt, never retried');
  assert.deepEqual(await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint }), { result: 'rate-limited', hop: 'target', endpoint: 'web.example.com:22', retryAfterMs: 10 * 60 * 1000 });
  assert.equal(env.networkCalls().length, 3);
  clock += 10 * 60 * 1000 + 1;
  assert.equal((await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint })).result, 'denied');
});

test('rate limit: two targets behind one bastion share the bastion budget', async (t) => {
  const keys = [fakeKey(70), fakeKey(71)];
  const env = setup({ keys: keys.map((k) => agentKey(k)), script: (cmd) => (cmd === 'ssh-add' ? agentListing(keys) : {}) });
  t.after(env.cleanup);
  const input = (hostId) => ({ hostId, keyFingerprint: keys[0].fingerprint, bastionKeyFingerprint: keys[1].fingerprint });
  assert.equal((await env.service.testMatch(input('app'))).result, 'matched');
  assert.equal((await env.service.testMatch(input('app'))).result, 'matched');
  assert.equal((await env.service.testMatch(input('app2'))).result, 'matched');
  const limited = await env.service.testMatch(input('app2'));
  assert.equal(limited.result, 'rate-limited');
  assert.equal(limited.hop, 'bastion');
  assert.equal(limited.endpoint, 'jump.example.com:2200');
  assert.ok(limited.retryAfterMs > 0 && limited.retryAfterMs <= 10 * 60 * 1000);
  assert.equal(env.networkCalls().length, 3);
  assert.equal(env.service.limiter.count('10.0.0.6:22'), 1);
});

test('rate limit: a host-key fetch counts against the endpoint', async (t) => {
  const key = fakeKey(80);
  const env = setup({ keys: [agentKey(key)], confirmed: [], script: (cmd) => {
    if (cmd === 'ssh-keyscan') return { stdout: `web.example.com ${HOST_KEY.publicKey}\n` };
    if (cmd === 'ssh-add') return agentListing([key]);
    return { code: 255, stderr: 'deploy@web.example.com: Permission denied (publickey).\n' };
  } });
  t.after(env.cleanup);
  const first = await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint });
  assert.equal(first.result, 'host-key-unknown');
  env.service.confirmHostKey({ hostId: 'web', fingerprint: HOST_KEY.fingerprint });
  assert.equal((await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint })).result, 'denied');
  assert.equal((await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint })).result, 'denied');
  assert.equal((await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint })).result, 'rate-limited');
  assert.deepEqual(env.networkCalls().map((c) => c.command), ['ssh-keyscan', 'ssh', 'ssh']);
});

test('host key, direct host: ssh-keyscan argv, unknown shows fingerprint, written to cretli-known_hosts only after confirmation', async (t) => {
  const key = fakeKey(90);
  const userKnownHosts = 'web.example.com ssh-ed25519 AAAAuserline\n';
  const env = setup({ hosts: [{ ...web, port: 2222 }], keys: [agentKey(key)], confirmed: [], script: (cmd) => {
    if (cmd === 'ssh-keyscan') return { stdout: fixture('keyscan-stdout.txt').replace('[127.0.0.1]:2222', '[web.example.com]:2222').replace(/ssh-ed25519 \S+/, HOST_KEY.publicKey), stderr: fixture('keyscan-stderr.txt') };
    if (cmd === 'ssh-add') return agentListing([key]);
    return {};
  } });
  t.after(env.cleanup);
  fs.writeFileSync(path.join(env.sshDir, 'known_hosts'), userKnownHosts);
  const result = await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint });
  assert.deepEqual(result, { result: 'host-key-unknown', hop: 'target', endpoint: 'web.example.com:2222', fingerprints: [HOST_KEY.fingerprint] });
  assert.deepEqual(env.networkCalls().map((c) => [c.command, ...c.args]), [['ssh-keyscan', '-p', '2222', '--', 'web.example.com']]);
  assert.equal(fs.existsSync(env.knownHosts), false, 'nothing written before confirmation');
  assert.throws(() => env.service.confirmHostKey({ hostId: 'web', fingerprint: fakeKey(1).fingerprint }), (err) => err.code === 'sshHostKeyNotPending');
  env.service.confirmHostKey({ hostId: 'web', fingerprint: HOST_KEY.fingerprint });
  assert.equal(fs.readFileSync(env.knownHosts, 'utf8'), `[web.example.com]:2222 ${HOST_KEY.publicKey}\n`);
  assert.equal(fs.statSync(env.knownHosts).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(env.sshDir, 'known_hosts'), 'utf8'), userKnownHosts, 'user known_hosts untouched');
  assert.deepEqual(env.projectStore.recorded.hostKeys, [{ hostId: 'web', fingerprint: HOST_KEY.fingerprint }]);
  assert.equal((await env.service.testMatch({ hostId: 'web', keyFingerprint: key.fingerprint })).result, 'matched');
});

test('host key, target behind a bastion: -F probe with accept-new into an empty tmp file, no ssh-keyscan to the target', async (t) => {
  const keys = [fakeKey(100, 't'), fakeKey(101, 'b')];
  const targetHostKey = fakeKey(902, '');
  const env = setup({ keys: keys.map((k) => agentKey(k)), confirmed: ['[jump.example.com]:2200'], script: (cmd, args, call) => {
    if (cmd === 'ssh-add') return agentListing(keys);
    if (cmd === 'ssh' && call.config) {
      const probeFile = /UserKnownHostsFile (\S+probe_known_hosts)/.exec(call.config)?.[1];
      call.probeEmpty = fs.readFileSync(probeFile, 'utf8') === '';
      call.probeMode = fs.statSync(probeFile).mode & 0o777;
      // What OpenSSH does with accept-new: append the target key.
      fs.appendFileSync(probeFile, `10.0.0.5 ${targetHostKey.publicKey}\n`);
      return { code: 255, stderr: fixture('via-target-probe.txt').replace(/localhost/g, '10.0.0.5') };
    }
    if (cmd === 'ssh-keygen' && args[0] === '-lf') return { stdout: keygenListing(args[1]) };
    return {};
  } });
  t.after(env.cleanup);
  const result = await env.service.testMatch({ hostId: 'app', keyFingerprint: keys[0].fingerprint, bastionKeyFingerprint: keys[1].fingerprint });
  assert.deepEqual(result, { result: 'host-key-unknown', hop: 'target', endpoint: '10.0.0.5:22', fingerprints: [targetHostKey.fingerprint] });
  assert.equal(env.calls.filter((c) => c.command === 'ssh-keyscan').length, 0);
  const probe = env.calls.find((c) => c.command === 'ssh');
  assert.deepEqual([probe.command, ...probe.args], ['ssh', '-F', probe.configPath, '--', 'app', 'true']);
  const probeKnownHosts = path.join(probe.dir, 'probe_known_hosts');
  const id = (k) => path.join(env.sshDir, 'cretli-keys', cretliKeyFileName(k.fingerprint));
  assert.equal(probe.config, [
    block({ alias: 'jump', hostname: 'jump.example.com', user: 'ops', port: 2200, identity: id(keys[1]), knownHosts: env.knownHosts }),
    '',
    block({ alias: 'app', hostname: '10.0.0.5', user: 'deploy', port: 22, identity: id(keys[0]), knownHosts: probeKnownHosts, proxyJump: 'jump', probe: true }),
    '',
  ].join('\n'));
  assert.ok(probe.probeEmpty);
  assert.equal(probe.probeMode, 0o600);
  assert.deepEqual(env.calls.find((c) => c.command === 'ssh-keygen').args, ['-lf', probeKnownHosts]);
  assert.equal(env.service.limiter.count('10.0.0.5:22'), 1);
  assert.equal(env.service.limiter.count('jump.example.com:2200'), 1);
  assert.deepEqual(fs.readdirSync(env.tmpRoot), []);
  assert.ok(!fs.readFileSync(env.knownHosts, 'utf8').includes(targetHostKey.publicKey));
  env.service.confirmHostKey({ hostId: 'app', hop: 'target', fingerprint: targetHostKey.fingerprint });
  assert.ok(fs.readFileSync(env.knownHosts, 'utf8').endsWith(`10.0.0.5 ${targetHostKey.publicKey}\n`));
});

test('host key: an unconfirmed bastion is fetched first and the target is not checked', async (t) => {
  const keys = [fakeKey(110), fakeKey(111)];
  const env = setup({ keys: keys.map((k) => agentKey(k)), confirmed: [], script: (cmd) => {
    if (cmd === 'ssh-add') return agentListing(keys);
    if (cmd === 'ssh-keyscan') return { stdout: `[jump.example.com]:2200 ${HOST_KEY.publicKey}\n` };
    return {};
  } });
  t.after(env.cleanup);
  const result = await env.service.testMatch({ hostId: 'app', keyFingerprint: keys[0].fingerprint, bastionKeyFingerprint: keys[1].fingerprint });
  assert.deepEqual(result, { result: 'host-key-unknown', hop: 'bastion', endpoint: 'jump.example.com:2200', fingerprints: [HOST_KEY.fingerprint] });
  assert.deepEqual(env.networkCalls().map((c) => [c.command, ...c.args]), [['ssh-keyscan', '-p', '2200', '--', 'jump.example.com']]);
  assert.equal(env.service.limiter.count('10.0.0.5:22'), 0);
  env.service.confirmHostKey({ hostId: 'app', hop: 'bastion', fingerprint: HOST_KEY.fingerprint });
  assert.equal(fs.readFileSync(env.knownHosts, 'utf8'), `[jump.example.com]:2200 ${HOST_KEY.publicKey}\n`);
  assert.deepEqual(env.projectStore.recorded.hostKeys, [{ hostId: 'bastion', fingerprint: HOST_KEY.fingerprint }]);
});

test('host key unknown/changed from recorded OpenSSH stderr, for the target and the bastion', async (t) => {
  const direct = { targetHostname: '127.0.0.1' };
  const via = { targetHostname: 'localhost', bastionHostname: '127.0.0.1' };
  const cases = [
    ['direct-unknown.txt', direct, 'host-key-unknown', 'target'],
    ['direct-changed.txt', direct, 'host-key-changed', 'target'],
    ['direct-denied.txt', direct, 'denied', 'target'],
    ['via-target-unknown.txt', via, 'host-key-unknown', 'target'],
    ['via-target-changed.txt', via, 'host-key-changed', 'target'],
    ['via-target-denied.txt', via, 'denied', 'target'],
    ['via-bastion-unknown.txt', via, 'host-key-unknown', 'bastion'],
    ['via-bastion-changed.txt', via, 'host-key-changed', 'bastion'],
    ['via-bastion-denied.txt', via, 'denied', 'bastion'],
    ['via-target-refused.txt', via, 'error', 'target'],
    ['direct-timeout.txt', { targetHostname: '203.0.113.10' }, 'timeout', 'target'],
  ];
  for (const [file, hops, result, hop] of cases) {
    const out = classifySshOutcome({ code: 255, stderr: fixture(file) }, hops);
    assert.equal(out.result, result, file);
    assert.equal(out.hop, hop, file);
  }
  assert.deepEqual(classifySshOutcome({ code: null, stderr: '', timedOut: true }, direct), { result: 'timeout', hop: 'target' });

  // End to end: a changed bastion key is a hard stop that names the bastion.
  const keys = [fakeKey(120), fakeKey(121)];
  const hosts = [{ ...bastion, hostname: '127.0.0.1', port: 2222 }, { ...app, hostname: 'localhost', port: 2222 }];
  const env = setup({ hosts, keys: keys.map((k) => agentKey(k)), confirmed: ['[127.0.0.1]:2222', '[localhost]:2222'], script: (cmd) => (cmd === 'ssh' ? { code: 255, stderr: fixture('via-bastion-changed.txt') } : agentListing(keys)) });
  t.after(env.cleanup);
  assert.deepEqual(await env.service.testMatch({ hostId: 'app', keyFingerprint: keys[0].fingerprint, bastionKeyFingerprint: keys[1].fingerprint }), { result: 'host-key-changed', hop: 'bastion' });
  assert.deepEqual(env.projectStore.recorded.matches, []);
});

test('cretli-keys file name has no "/" even when the fingerprint does', () => {
  let key = fakeKey(0);
  for (let seed = 1; !key.fingerprint.slice(7).includes('/'); seed += 1) key = fakeKey(seed);
  const name = cretliKeyFileName(key.fingerprint);
  assert.ok(key.fingerprint.includes('/'));
  assert.match(name, /^[0-9a-f]{64}\.pub$/);
  assert.equal(name.includes('/'), false);
  assert.throws(() => cretliKeyFileName('SHA256:../../etc/passwd'), (err) => err.code === 'sshKeyUnknown');
});


test('SSH values reject every dollar sign and preserve supported literal paths', () => {
  for (const value of ['~/${HOME}/id', '$HOME/x', 'a$b']) {
    assert.throws(() => assertSafeSshValue(value, 'identityFile'),
      (err) => err.code === 'sshUnsafeValue' && err.status === 400);
  }
  for (const value of ['~/.ssh/id_ed25519', '/home/u/.ssh/id-key', 'deploy@example.com', '::1', 22]) {
    assert.equal(assertSafeSshValue(value, 'value'), String(value));
  }
});

for (const fullHop of ['target', 'bastion']) {
  for (const existing of [false, true]) {
    test(`full ${fullHop} keyRefs: ${existing ? 'existing fingerprint connects' : 'new fingerprint stops before subprocesses or rate consumption'}`, async (t) => {
      const targetKey = fakeKey(200);
      const jumpKey = fakeKey(201);
      const testedKey = fullHop === 'target' ? targetKey : jumpKey;
      const refs = Array.from({ length: LIMITS.keyRefs }, (_, i) => fakeKey(i + 10).fingerprint);
      if (existing) refs[0] = testedKey.fingerprint;
      const hosts = [{ ...app, keyRefs: fullHop === 'target' ? refs : [] },
        { ...bastion, keyRefs: fullHop === 'bastion' ? refs : [] }];
      const keys = [targetKey, jumpKey];
      const env = setup({ hosts, keys: keys.map((k) => agentKey(k)),
        script: (cmd) => cmd === 'ssh-add' ? agentListing(keys) : {} });
      t.after(env.cleanup);
      const endpoints = ['10.0.0.5:22', 'jump.example.com:2200'];
      // Preserve an existing hit too: rejection must neither consume nor reset the budget.
      env.service.limiter.take(endpoints.map((endpoint) => ({ endpoint, hop: 'target' })));
      const input = { hostId: 'app', keyFingerprint: targetKey.fingerprint, bastionKeyFingerprint: jumpKey.fingerprint };
      if (existing) {
        assert.equal((await env.service.testMatch(input)).result, 'matched');
        assert.equal(env.networkCalls().length, 1);
        assert.equal(env.networkCalls()[0].command, 'ssh');
        assert.equal(env.projectStore.recorded.matches.length, 2);
      } else {
        await assert.rejects(env.service.testMatch(input),
          (err) => err.code === 'sshKeyRefsFull' && err.status === 409 && err.field === `${fullHop}.keyFingerprint`);
        assert.deepEqual(env.calls, []);
        assert.deepEqual(env.projectStore.recorded.matches, []);
      }
      for (const endpoint of endpoints) assert.equal(env.service.limiter.count(endpoint), existing ? 2 : 1);
    });
  }
}
