/**
 * SSH key inventory: private key files are never read or passed to a runner,
 * key records in data/ssh-keys.json, host suggestions, store integration.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSshKeyInventory, createSshKeyStore, parseKeygenLine, parseKnownHostsNames } from '../lib/projects/ssh-keys.js';
import { createProjectStore } from '../lib/projects/store.js';
import { fakeKey, fakeRunner, keygenListing, layout } from './projects-ssh-helpers.js';

const READ_METHODS = ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream', 'copyFileSync', 'copyFile'];

/**
 * Record every path passed to an fs read entry point while `fn` runs.
 * @param {() => Promise<any>} fn
 */
async function spyReads(fn) {
  /** @type {string[]} */
  const seen = [];
  const originals = {};
  const promiseOriginals = { readFile: fs.promises.readFile, open: fs.promises.open };
  for (const name of READ_METHODS) {
    originals[name] = fs[name];
    fs[name] = function spied(file, ...rest) { seen.push(String(file)); return originals[name].call(this, file, ...rest); };
  }
  fs.promises.readFile = function spied(file, ...rest) { seen.push(String(file)); return promiseOriginals.readFile.call(this, file, ...rest); };
  fs.promises.open = function spied(file, ...rest) { seen.push(String(file)); return promiseOriginals.open.call(this, file, ...rest); };
  try {
    return { result: await fn(), seen };
  } finally {
    for (const name of READ_METHODS) fs[name] = originals[name];
    Object.assign(fs.promises, promiseOriginals);
  }
}

test('inventory never reads or passes private key files; reports private keys without .pub', async (t) => {
  const env = layout();
  t.after(env.cleanup);
  const disk = fakeKey(1, 'me@laptop');
  const pubOnly = fakeKey(2, 'deploy');
  const agentOnly = fakeKey(3, 'bitwarden-item');
  const write = (name, text, mode = 0o600) => fs.writeFileSync(path.join(env.sshDir, name), text, { mode });
  // Split so secret scanners do not flag this obvious fixture.
  const PRIVATE = ['-----BEGIN OPENSSH ', 'PRIVATE KEY-----\nnot a real key\n-----END OPENSSH ', 'PRIVATE KEY-----\n'].join('');
  write('id_ed25519', PRIVATE);
  write('id_ed25519.pub', `${disk.line}\n`, 0o644);
  write('deploy_key.pub', `${pubOnly.line}\n`, 0o644);
  write('id_rsa', PRIVATE);
  write('server.pem', PRIVATE);
  write('config', 'Host web\n  HostName web.example.com\n  IdentityFile ~/.ssh/id_ed25519\nHost *.internal !bad\n');
  write('known_hosts', `web.example.com ssh-ed25519 AAAA\n[db.example.com]:2222,10.0.0.9 ssh-ed25519 AAAA\n|1|abc=|def= ssh-ed25519 AAAA\n|1|ghi=|jkl= ssh-rsa AAAA\n`);
  const privateFiles = ['id_ed25519', 'id_rsa', 'server.pem'].map((n) => path.join(env.sshDir, n));

  const { runner, calls } = fakeRunner((cmd, args) => {
    if (cmd === 'ssh-keygen' && args[0] === '-lf') return { stdout: keygenListing(args[1]) };
    if (cmd === 'ssh-add') return { stdout: `${disk.line}\n${agentOnly.line}\n` };
    if (cmd === 'ssh' && args[0] === '-G') return { stdout: 'user deploy\nhostname web.example.com\nport 22\nidentityfile ~/.ssh/id_ed25519\nproxyjump none\n' };
    return {};
  });
  const inventory = createSshKeyInventory({ homeDir: env.homeDir, dataDir: env.dataDir, tmpRoot: env.tmpRoot, runner, instance: 'wsl-box', now: () => new Date('2026-11-28T12:00:00Z') });
  const { result, seen } = await spyReads(() => inventory.refresh());

  for (const file of privateFiles) {
    assert.ok(!seen.includes(file), `fs never reads ${file}`);
    assert.ok(!calls.some((c) => c.args.some((a) => a === file || a.startsWith(`${file} `))), `runner never gets ${file}`);
  }
  // Reading public files, config and known_hosts is allowed.
  assert.ok(seen.includes(path.join(env.sshDir, 'id_ed25519.pub')));
  assert.ok(seen.includes(path.join(env.sshDir, 'config')));
  assert.ok(calls.some((c) => c.command === 'ssh-add' && c.args[0] === '-L'));
  assert.deepEqual(result.privateWithoutPub, ['id_rsa', 'server.pem']);
  assert.deepEqual(result.missingPrivate, [pubOnly.fingerprint]);

  const byFp = new Map(result.keys.map((k) => [k.fingerprint, k]));
  assert.deepEqual(byFp.get(disk.fingerprint), {
    fingerprint: disk.fingerprint, type: 'ED25519', bits: 256, comment: 'me@laptop', publicKey: disk.publicKey,
    location: { kind: 'file', path: path.join(env.sshDir, 'id_ed25519'), instance: 'wsl-box' },
    firstSeen: '2026-11-28T12:00:00.000Z', lastSeen: '2026-11-28T12:00:00.000Z',
  });
  assert.deepEqual(byFp.get(agentOnly.fingerprint).location, { kind: 'agent', instance: 'wsl-box' });
  assert.equal(byFp.get(agentOnly.fingerprint).bits, 256);
  assert.equal(result.keys.length, 3);

  assert.deepEqual(result.suggestions.hosts, [
    { source: 'config', alias: 'web', hostname: 'web.example.com', port: 22, user: 'deploy', identityFiles: [path.join(env.sshDir, 'id_ed25519')], proxyJump: '' },
    { source: 'known_hosts', hostname: 'db.example.com', port: 2222 },
    { source: 'known_hosts', hostname: '10.0.0.9', port: 22 },
  ]);
  assert.equal(result.suggestions.hashedKnownHosts, 2);
  assert.deepEqual(calls.filter((c) => c.command === 'ssh').map((c) => c.args), [['-G', '--', 'web']]);

  // Records persisted with mode 0o600; nothing written under ~/.ssh by the inventory.
  const store = createSshKeyStore({ dataDir: env.dataDir });
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.equal(store.list().length, 3);
  assert.deepEqual(fs.readdirSync(env.sshDir).sort(), ['config', 'deploy_key.pub', 'id_ed25519', 'id_ed25519.pub', 'id_rsa', 'known_hosts', 'server.pem']);
  assert.deepEqual(fs.readdirSync(env.tmpRoot), []);
});

test('key store: per-instance records, firstSeen kept, human-set kind kept on refresh', () => {
  const env = layout();
  try {
    const store = createSshKeyStore({ dataDir: env.dataDir });
    const key = fakeKey(5);
    const rec = { fingerprint: key.fingerprint, type: 'ED25519', comment: 'c', publicKey: key.publicKey, location: { kind: 'agent' } };
    store.merge('a', [rec], '2026-01-01T00:00:00.000Z');
    store.merge('b', [rec], '2026-01-02T00:00:00.000Z');
    store.updateLocation('a', key.fingerprint, { kind: 'bitwarden', itemName: 'Prod deploy key' });
    store.merge('a', [rec], '2026-01-03T00:00:00.000Z');
    const [a, b] = store.list();
    assert.deepEqual(a.location, { kind: 'bitwarden', itemName: 'Prod deploy key', instance: 'a' });
    assert.equal(a.firstSeen, '2026-01-01T00:00:00.000Z');
    assert.equal(a.lastSeen, '2026-01-03T00:00:00.000Z');
    assert.equal(b.location.instance, 'b');
    assert.throws(() => store.updateLocation('a', key.fingerprint, { kind: 'file' }), (err) => err.code === 'projectInvalid');
    assert.throws(() => store.updateLocation('a', 'SHA256:nope', { kind: 'agent' }), (err) => err.code === 'sshKeyUnknown');
  } finally { env.cleanup(); }
});

test('parsers: ssh-keygen -l line and known_hosts names', () => {
  const key = fakeKey(6);
  assert.deepEqual(parseKeygenLine(`256 ${key.fingerprint} me@host (ED25519)`), { bits: 256, fingerprint: key.fingerprint, comment: 'me@host', type: 'ED25519' });
  assert.equal(parseKeygenLine(`3072 ${key.fingerprint} no comment (RSA)`).comment, '');
  assert.deepEqual(parseKnownHostsNames('@cert-authority *.example.com ssh-rsa AAAA\n# c\n-evil ssh-rsa AAAA\n'), { hosts: [], hashed: 0 });
});

test('project store records a key match and a confirmed host key on the host', () => {
  const env = layout();
  try {
    const store = createProjectStore({ dataDir: env.dataDir });
    const created = store.create({ name: 'Shop', environments: [{ kind: 'production', label: 'Prod', hosts: [{ id: 'h1', alias: 'web', hostname: 'web.example.com' }] }] });
    assert.equal('keyMatches' in created.environments[0].hosts[0], false, 'stage 1 shape unchanged until a match');
    const key = fakeKey(7);
    store.recordKeyMatch('h1', key.fingerprint, '2026-11-28T12:00:00.000Z');
    store.recordKeyMatch('h1', key.fingerprint, '2026-11-28T13:00:00.000Z');
    store.addHostKeyFingerprint('h1', key.fingerprint);
    const host = store.list()[0].environments[0].hosts[0];
    assert.deepEqual(host.keyRefs, [key.fingerprint]);
    assert.deepEqual(host.keyMatches, [{ fingerprint: key.fingerprint, at: '2026-11-28T13:00:00.000Z' }]);
    assert.deepEqual(host.hostKeyFingerprints, [key.fingerprint]);
    // A UI save echoes keyMatches back; invalid entries are refused.
    const project = store.list()[0];
    store.update(project.id, { environments: project.environments });
    assert.throws(() => store.update(project.id, { environments: [{ ...project.environments[0], hosts: [{ ...host, keyMatches: [{ fingerprint: 'x', at: '2026-01-01' }] }] }] }),
      (err) => err.code === 'projectInvalid');
    assert.throws(() => store.recordKeyMatch('missing', key.fingerprint, '2026-11-28T12:00:00.000Z'), (err) => err.code === 'sshHostUnknown');
  } finally { env.cleanup(); }
});
