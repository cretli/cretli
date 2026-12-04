/**
 * Generated ssh config (stage 3): deterministic rendering, refused directives
 * and characters, ProxyJump only to aliases of the file, ownership checks of
 * the atomic write, read-only Include detection, and alias conflict detection
 * on `ssh -G` outputs recorded from OpenSSH (tests/fixtures/ssh-g).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assertGeneratedConfig, collectConfigHosts, configMarker, cretliConfigPaths, detectInclude,
  renderCretliSshConfig, stripCretliIncludes, writeCretliSshConfig,
} from '../lib/projects/ssh-config.js';
import { compareSshG, detectAliasConflicts, replaceAliasToken } from '../lib/projects/ssh-config-conflicts.js';
import { createSshConnectService } from '../lib/projects/connect.js';
import { createProjectStore } from '../lib/projects/store.js';
import { createSshKeyStore, cretliKeyFileName } from '../lib/projects/ssh-keys.js';
import { fakeKey, fakeRunner, layout } from './projects-ssh-helpers.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'ssh-g');
const CONTROL = 'cretli-ctl-5f3a9c1e';
const ID_A = '0011223344556677';
const ID_B = '8899aabbccddeeff';

const host = (id, alias, extra = {}) => ({ id, alias, hostname: `${alias}.example.com`, port: 22, user: 'deploy', identityFiles: [], ...extra });

test('render: deterministic, sorted, self-contained blocks with a bastion', () => {
  const homeDir = '/home/dev';
  const hosts = [
    host('w', 'web', { jumpHostId: 'b', identityFiles: ['/home/dev/.ssh/id_ed25519'] }),
    host('b', 'bastion', { port: 2222, identityFiles: ['/home/dev/.ssh/cretli-keys/ab.pub'] }),
  ];
  const one = renderCretliSshConfig({ instanceId: ID_A, hosts, homeDir });
  const two = renderCretliSshConfig({ instanceId: ID_A, hosts: [...hosts].reverse(), homeDir });
  assert.equal(one.text, two.text);
  assert.deepEqual(one.aliases, ['bastion', 'web']);
  assert.equal(one.text, [
    configMarker(ID_A),
    '',
    'Host bastion',
    '  HostName bastion.example.com',
    '  User deploy',
    '  Port 2222',
    '  IdentitiesOnly yes',
    '  IdentityFile ~/.ssh/cretli-keys/ab.pub',
    '  UserKnownHostsFile ~/.ssh/cretli-known_hosts ~/.ssh/known_hosts',
    '',
    'Host web',
    '  HostName web.example.com',
    '  User deploy',
    '  Port 22',
    '  IdentitiesOnly yes',
    '  IdentityFile ~/.ssh/id_ed25519',
    '  UserKnownHostsFile ~/.ssh/cretli-known_hosts ~/.ssh/known_hosts',
    '  ProxyJump bastion',
    '',
  ].join('\n'));
  assert.doesNotMatch(one.text, /ProxyCommand|LocalCommand|Match|Include/);
});

test('render: unsafe values, duplicates and missing bastions are left out', () => {
  const hosts = [
    host('1', 'pct', { hostname: 'a%h' }),
    host('2', 'bang', { hostname: '!evil' }),
    host('3', 'space', { user: 'a b' }),
    host('4', 'nl', { hostname: 'x\nProxyCommand nc' }),
    host('5', 'dup'), host('6', 'dup'),
    host('7', 'orphan', { jumpHostId: 'missing' }),
    host('8', 'behind-bad', { jumpHostId: '1' }),
    host('9', 'key-space', { identityFiles: ['/opt/my keys/id'] }),
    host('10', 'ok'),
  ];
  const out = renderCretliSshConfig({ instanceId: ID_A, hosts, homeDir: '/home/dev' });
  assert.deepEqual(out.aliases, ['ok']);
  const reasons = Object.fromEntries(out.skipped.map((s) => [s.hostId, s.reason]));
  assert.deepEqual(reasons, {
    1: 'unsafeValue', 2: 'unsafeValue', 3: 'unsafeValue', 4: 'unsafeValue', 5: 'aliasDuplicate', 6: 'aliasDuplicate',
    7: 'jumpHostUnavailable', 8: 'jumpHostUnavailable', 9: 'unsafeValue',
  });
  assert.doesNotMatch(out.text, /[%!]|ProxyCommand/);
});

test('render: ProxyJump only names an alias of the file; a chained bastion is refused', () => {
  const out = renderCretliSshConfig({
    instanceId: ID_A, homeDir: '/h',
    hosts: [host('a', 'a1', { jumpHostId: 'b' }), host('b', 'b1', { jumpHostId: 'c' }), host('c', 'c1')],
  });
  assert.deepEqual(out.aliases.sort(), ['b1', 'c1']);
  const jumps = [...out.text.matchAll(/ProxyJump (\S+)/g)].map((m) => m[1]);
  for (const jump of jumps) assert.ok(out.aliases.includes(jump));
  assert.deepEqual(out.skipped.map((s) => s.alias), ['a1']);
});

test('assertGeneratedConfig refuses forbidden directives and characters', () => {
  const head = `${configMarker(ID_A)}\n\nHost x\n`;
  for (const bad of ['  ProxyCommand nc %h %p', '  LocalCommand id', '  Match all', '  Include /etc/x', '  RemoteCommand id',
    '  HostName a%h', '  HostName !a', '  User a b', 'Host *', 'Host a !b', '  ServerAliveInterval 30', 'HostName unindented']) {
    assert.throws(() => assertGeneratedConfig(`${head}${bad}\n`), (err) => err.code === 'sshConfigForbidden' || err.code === 'sshUnsafeValue', bad);
  }
  assert.doesNotThrow(() => assertGeneratedConfig(`${head}  HostName x.example.com\n`));
});

test('collectConfigHosts: file key → private path, agent key → cretli-keys/<hex>.pub, latest match first', () => {
  const agent = fakeKey(1);
  const file = fakeKey(2);
  const keys = [
    { fingerprint: agent.fingerprint, publicKey: agent.publicKey, location: { kind: 'agent', instance: 'box' } },
    { fingerprint: file.fingerprint, publicKey: file.publicKey, location: { kind: 'file', path: '/home/dev/.ssh/id_x', instance: 'box' } },
    { fingerprint: file.fingerprint, publicKey: file.publicKey, location: { kind: 'file', path: '/other/box', instance: 'other' } },
  ];
  const projects = [{ environments: [{ hosts: [{
    id: 'h', alias: 'web', hostname: 'w', port: 22, user: '',
    keyRefs: [file.fingerprint, agent.fingerprint],
    keyMatches: [{ fingerprint: file.fingerprint, at: '2026-01-01T00:00:00Z' }, { fingerprint: agent.fingerprint, at: '2026-02-01T00:00:00Z' }],
  }] }] }];
  const out = collectConfigHosts({ projects, keys, instance: 'box', cretliKeysDir: '/home/dev/.ssh/cretli-keys' });
  assert.deepEqual(out.hosts[0].identityFiles, [`/home/dev/.ssh/cretli-keys/${cretliKeyFileName(agent.fingerprint)}`, '/home/dev/.ssh/id_x']);
  assert.deepEqual(out.pubKeys.map((k) => k.fingerprint), [agent.fingerprint]);
  const text = renderCretliSshConfig({ instanceId: ID_A, hosts: out.hosts, homeDir: '/home/dev' }).text;
  assert.match(text, new RegExp(`IdentityFile ~/.ssh/cretli-keys/${cretliKeyFileName(agent.fingerprint)}\\n`));
});

test('write: atomic 0o600 file in a 0o700 config.d, marker first, unchanged content not rewritten', (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const text = renderCretliSshConfig({ instanceId: ID_A, hosts: [host('w', 'web')], homeDir: dirs.homeDir }).text;
  const first = writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text });
  const paths = cretliConfigPaths({ homeDir: dirs.homeDir, instanceId: ID_A });
  assert.equal(first.file, paths.file);
  assert.equal(first.changed, true);
  assert.equal(fs.statSync(paths.configDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(paths.file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(paths.file, 'utf8'), text);
  assert.equal(writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text }).changed, false);
  assert.deepEqual(fs.readdirSync(paths.configDir), [`cretli-${ID_A}`]);
});

test('ownership: no marker, a symlink, a foreign dir owner or a writable dir refuse the write', (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const paths = cretliConfigPaths({ homeDir: dirs.homeDir, instanceId: ID_A });
  const text = renderCretliSshConfig({ instanceId: ID_A, hosts: [host('w', 'web')], homeDir: dirs.homeDir }).text;
  fs.mkdirSync(paths.configDir, { mode: 0o700 });

  fs.writeFileSync(paths.file, 'Host mine\n  HostName my.example.com\n', { mode: 0o600 });
  assert.throws(() => writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text }), { code: 'sshConfigFileForeign' });
  assert.equal(fs.readFileSync(paths.file, 'utf8'), 'Host mine\n  HostName my.example.com\n');

  // Marker of another instance in this instance's file name is foreign too.
  fs.writeFileSync(paths.file, `${configMarker(ID_B)}\n`);
  assert.throws(() => writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text }), { code: 'sshConfigFileForeign' });
  fs.rmSync(paths.file);

  const victim = path.join(dirs.root, 'victim');
  fs.writeFileSync(victim, `${configMarker(ID_A)}\n`);
  fs.symlinkSync(victim, paths.file);
  assert.throws(() => writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text }), { code: 'sshConfigFileSymlink' });
  assert.equal(fs.readFileSync(victim, 'utf8'), `${configMarker(ID_A)}\n`);
  fs.rmSync(paths.file);

  assert.throws(() => writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text, uid: 4242 }), { code: 'sshConfigDirUnsafe' });
  fs.chmodSync(paths.configDir, 0o777);
  assert.throws(() => writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text }), { code: 'sshConfigDirUnsafe' });
  fs.chmodSync(paths.configDir, 0o700);

  fs.rmSync(paths.configDir, { recursive: true });
  const realDir = path.join(dirs.root, 'elsewhere');
  fs.mkdirSync(realDir, { mode: 0o700 });
  fs.symlinkSync(realDir, paths.configDir);
  assert.throws(() => writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text }), { code: 'sshConfigDirUnsafe' });
  assert.deepEqual(fs.readdirSync(realDir), []);
});

test('ownership: two instances keep their own files', (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const textA = renderCretliSshConfig({ instanceId: ID_A, hosts: [host('w', 'web-a')], homeDir: dirs.homeDir }).text;
  const textB = renderCretliSshConfig({ instanceId: ID_B, hosts: [host('w', 'web-b')], homeDir: dirs.homeDir }).text;
  writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text: textA });
  writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_B, text: textB });
  writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text: textA.replace('web-a', 'web-a2') });
  const a = cretliConfigPaths({ homeDir: dirs.homeDir, instanceId: ID_A }).file;
  const b = cretliConfigPaths({ homeDir: dirs.homeDir, instanceId: ID_B }).file;
  assert.match(fs.readFileSync(a, 'utf8'), /Host web-a2\n/);
  assert.equal(fs.readFileSync(b, 'utf8'), textB);
  // A text carrying the other instance's marker is refused before anything is written.
  assert.throws(() => writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text: textB }), { code: 'sshConfigForbidden' });
  assert.equal(fs.readFileSync(b, 'utf8'), textB);
});

test('detectInclude: top-level, inside a block, globs, absent; stripCretliIncludes keeps other files', (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const file = cretliConfigPaths({ homeDir: dirs.homeDir, instanceId: ID_A }).file;
  const top = detectInclude({ userConfigText: `Include ~/.ssh/config.d/cretli-${ID_A}\nHost x\n`, homeDir: dirs.homeDir, file });
  assert.deepEqual(top, { present: true, beforeFirstHost: true, line: 1 });
  assert.equal(detectInclude({ userConfigText: 'Include config.d/*\n', homeDir: dirs.homeDir, file }).present, true);
  assert.equal(detectInclude({ userConfigText: `include = ${file}\n`, homeDir: dirs.homeDir, file }).present, true);
  const nested = detectInclude({ userConfigText: `Host x\n  Include config.d/cretli-${ID_A}\n`, homeDir: dirs.homeDir, file });
  assert.deepEqual(nested, { present: true, beforeFirstHost: false, line: 2 });
  assert.equal(detectInclude({ userConfigText: `# Include config.d/cretli-${ID_A}\n`, homeDir: dirs.homeDir, file }).present, false);
  assert.equal(detectInclude({ userConfigText: `Include config.d/cretli-${ID_B}\n`, homeDir: dirs.homeDir, file }).present, false);

  const configDir = path.dirname(file);
  fs.mkdirSync(configDir, { mode: 0o700 });
  fs.writeFileSync(path.join(configDir, 'work'), 'Host w\n');
  fs.writeFileSync(file, `${configMarker(ID_A)}\n`);
  const stripped = stripCretliIncludes({ userConfigText: `Include config.d/*\nInclude ~/.ssh/config.d/cretli-${ID_A} /etc/extra\nHost a\n`, homeDir: dirs.homeDir, file });
  assert.equal(stripped, `Include ${path.join(configDir, 'work')}\nInclude /etc/extra\nHost a\n`);
});

test('the user ~/.ssh/config is never written (fs spy over status + connect)', async (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const userConfig = path.join(dirs.sshDir, 'config');
  const original = `Include ~/.ssh/config.d/cretli-*\nHost *\n  ServerAliveInterval 30\n`;
  fs.writeFileSync(userConfig, original, { mode: 0o600 });
  const before = fs.statSync(userConfig).mtimeMs;
  const store = createProjectStore({ dataDir: dirs.dataDir });
  const agent = fakeKey(3);
  createSshKeyStore({ dataDir: dirs.dataDir }).merge('box', [{ fingerprint: agent.fingerprint, type: 'ED25519', comment: '', publicKey: agent.publicKey, location: { kind: 'agent' } }], '2026-01-01T00:00:00Z');
  store.create({ name: 'Shop', workspaceFolders: [dirs.root], environments: [{ kind: 'production', label: 'P', hosts: [{ id: 'web', alias: 'web', hostname: 'web.example.com', keyRefs: [agent.fingerprint] }] }] });

  const touched = [];
  for (const name of ['writeFileSync', 'appendFileSync', 'renameSync', 'copyFileSync', 'unlinkSync', 'rmSync', 'truncateSync', 'symlinkSync', 'chmodSync', 'openSync', 'createWriteStream']) {
    const original = fs[name];
    t.mock.method(fs, name, (...args) => {
      if (typeof args[0] === 'string') touched.push({ name, file: path.resolve(args[0]), flags: args[1] });
      if (name === 'renameSync' && typeof args[1] === 'string') touched.push({ name, file: path.resolve(args[1]) });
      return original.apply(fs, args);
    });
  }
  const launched = [];
  const fake = fakeRunner((cmd, args) => (cmd === 'ssh' && args[0] === '-G' ? { stdout: `hostname ${args.at(-1)}\nport 22\n` } : {}));
  const service = createSshConnectService({
    projectStore: store, homeDir: dirs.homeDir, dataDir: dirs.dataDir, tmpRoot: dirs.tmpRoot, runner: fake.runner, instance: 'box',
    launchTask: (spec) => { launched.push(spec); return { runId: 'r1', pid: 1 }; },
  });
  const status = await service.status();
  assert.equal(status.include.present, true);
  service.connect({ alias: 'web' });
  t.mock.restoreAll();

  const writes = touched.filter((c) => c.name !== 'openSync' || /[wa+]/.test(String(c.flags)) || (typeof c.flags === 'number' && (c.flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR))));
  assert.ok(writes.some((c) => c.file.startsWith(path.join(dirs.sshDir, 'config.d'))), 'the generated file was written');
  assert.deepEqual(writes.filter((c) => c.file === userConfig), []);
  assert.equal(fs.readFileSync(userConfig, 'utf8'), original);
  assert.equal(fs.statSync(userConfig).mtimeMs, before);
  assert.ok(fs.existsSync(path.join(dirs.sshDir, 'cretli-keys', cretliKeyFileName(agent.fingerprint))));
  assert.equal(launched.length, 1);
});

/** @param {string} name */
function fixture(name) {
  const dir = path.join(FIXTURES, name);
  const read = (file) => fs.readFileSync(path.join(dir, file), 'utf8');
  return { dir, config: read('config'), output: (alias) => read(`${alias}.txt`) };
}

/**
 * Conflict check over one recorded case: the runner answers from the
 * fixture outputs and records the config copy it was given.
 * @param {string} name
 * @param {string[]} aliases
 * @param {string} homeDir
 * @param {string} tmpRoot
 */
async function conflictsFor(name, aliases, homeDir, tmpRoot) {
  const fx = fixture(name);
  const file = cretliConfigPaths({ homeDir, instanceId: ID_A }).file;
  const fake = fakeRunner((cmd, args, call) => {
    call.copy = fs.readFileSync(args[2], 'utf8');
    call.copyMode = fs.statSync(args[2]).mode & 0o777;
    return { stdout: fx.output(args.at(-1)) };
  });
  const result = await detectAliasConflicts({ aliases, userConfigText: fx.config, homeDir, file, runner: fake.runner, tmpRoot, controlAlias: CONTROL });
  return { result, calls: fake.calls };
}

test('conflicts on recorded ssh -G fixtures: cases (a)–(f)', async (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const run = (name, aliases) => conflictsFor(name, aliases, dirs.homeDir, dirs.tmpRoot);

  // (a) Two different aliases, no user blocks: `hostname <alias>` is the only difference.
  const a = await run('a-no-user-blocks', ['shop-prod', 'staging-db']);
  assert.deepEqual(a.result, { available: true, conflicts: [], errors: [] });
  assert.match(fixture('a-no-user-blocks').output('shop-prod'), /^hostname shop-prod$/m);
  assert.deepEqual(a.calls.map((c) => c.args.at(-1)), [CONTROL, 'shop-prod', 'staging-db']);
  assert.ok(a.calls.every((c) => c.args[0] === '-G' && c.args[1] === '-F' && c.args[3] === '--' && c.copyMode === 0o600));

  // (b) Include of the Cretli file plus Cretli blocks: the copy has no Cretli Include.
  const b = await run('b-include-cretli-blocks', ['shop-prod']);
  assert.deepEqual(b.result.conflicts, []);
  assert.doesNotMatch(b.calls[0].copy, /cretli-/);
  assert.match(b.calls[0].copy, /ServerAliveInterval 30/);

  // (c) A user `Host shop-prod` block with its own HostName wins first-match.
  const c = await run('c-user-host-block', ['shop-prod']);
  assert.deepEqual(c.result.conflicts, [{ alias: 'shop-prod', keys: ['hostname', 'user'] }]);

  // (d) `Host *` with User/Port applies to every alias alike.
  assert.deepEqual((await run('d-host-star', ['shop-prod'])).result.conflicts, []);

  // (e) A user block that only adds ProxyCommand.
  assert.deepEqual((await run('e-proxycommand-only', ['shop-prod'])).result.conflicts, [{ alias: 'shop-prod', keys: ['proxycommand'] }]);

  // (f) ControlPath built from %h holds the alias; normalized away.
  const fOut = fixture('f-controlpath').output('shop-prod');
  assert.match(fOut, /^controlpath .*@shop-prod:22$/m);
  assert.deepEqual((await run('f-controlpath', ['shop-prod'])).result.conflicts, []);
});

test('normalization replaces whole alias tokens only and compares every key', () => {
  assert.equal(replaceAliasToken('/h/.ssh/cm-u@shop-prod:22', 'shop-prod', 'C'), '/h/.ssh/cm-u@C:22');
  assert.equal(replaceAliasToken('shop-prod.example.com', 'shop-prod', 'C'), 'shop-prod.example.com');
  assert.equal(replaceAliasToken('xshop-prod', 'shop-prod', 'C'), 'xshop-prod');
  assert.deepEqual(compareSshG('hostname a\nport 22\n', 'hostname C\nport 22\nidentityagent /x\n', 'a', 'C'), ['identityagent']);
  assert.deepEqual(compareSshG('hostname a\nremotecommand id\n', 'hostname C\n', 'a', 'C'), ['remotecommand']);
  // An identical value that happens to contain the alias is not a difference.
  assert.deepEqual(compareSshG('hostname a\nidentityfile ~/.ssh/a\n', 'hostname C\nidentityfile ~/.ssh/a\n', 'a', 'C'), []);
  const hash = 'controlpath /s/' + 'a'.repeat(40);
  assert.deepEqual(compareSshG(`hostname a\n${hash}\n`, `hostname C\ncontrolpath /s/${'b'.repeat(40)}\n`, 'a', 'C'), []);
});

test('ssh missing: the conflict check reports unavailable', async (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const fake = fakeRunner(() => ({ code: null, error: 'ENOENT' }));
  const out = await detectAliasConflicts({ aliases: ['a'], userConfigText: '', homeDir: dirs.homeDir, file: '/x', runner: fake.runner, tmpRoot: dirs.tmpRoot });
  assert.deepEqual(out, { available: false, conflicts: [], errors: ['sshMissing'] });
});

let hasSsh = false;
try { execFileSync('ssh', ['-V'], { stdio: 'ignore' }); hasSsh = true; } catch { hasSsh = false; }

test('integration with the real ssh -G binary (skipped without ssh)', { skip: !hasSsh && 'ssh binary not found' }, async (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const file = cretliConfigPaths({ homeDir: dirs.homeDir, instanceId: ID_A }).file;
  const expected = {
    'a-no-user-blocks': [], 'd-host-star': [], 'f-controlpath': [],
    'c-user-host-block': ['shop-prod'], 'e-proxycommand-only': ['shop-prod'],
  };
  for (const [name, conflicted] of Object.entries(expected)) {
    const out = await detectAliasConflicts({ aliases: ['shop-prod'], userConfigText: fixture(name).config, homeDir: dirs.homeDir, file, tmpRoot: dirs.tmpRoot });
    assert.equal(out.available, true, name);
    assert.deepEqual(out.conflicts.map((c) => c.alias), conflicted, name);
  }
  // (b) with a real Cretli file under the temporary HOME: the Include is stripped.
  const text = renderCretliSshConfig({ instanceId: ID_A, hosts: [host('s', 'shop-prod', { hostname: '203.0.113.10' })], homeDir: dirs.homeDir }).text;
  writeCretliSshConfig({ homeDir: dirs.homeDir, instanceId: ID_A, text });
  const userConfigText = `Include ${file}\n\nHost *\n  ServerAliveInterval 30\n`;
  const b = await detectAliasConflicts({ aliases: ['shop-prod'], userConfigText, homeDir: dirs.homeDir, file, tmpRoot: dirs.tmpRoot });
  assert.deepEqual(b.conflicts, []);
  // The generated file parses as a valid ssh config on its own.
  const g = execFileSync('ssh', ['-G', '-F', file, '--', 'shop-prod'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.match(g, /^hostname 203\.0\.113\.10$/m);
  assert.match(g, /^identitiesonly yes$/m);
});
