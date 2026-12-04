/**
 * "Prepare audit" package generator (stage 4b): empty fromAddresses blocks
 * the package, the rendered installer carries the audit public key and the
 * `from=` of the settings, bastion packages get `permitopen` of the target
 * (exact HostName) and `command="/bin/false"`, roles merge per server
 * identity, and registry/setting/key changes mark packages stale.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fakeKey, layout, stubProjectStore } from './projects-ssh-helpers.js';
import {
  SERVER_AGENT_DIR, createInstallerService, normalizeFromAddresses, permitOpenDest, planPackages, serverIdentity,
} from '../lib/servers/installer.js';
import { createServerAuditStore } from '../lib/servers/audit-key-store.js';
import { createServerCollector } from '../lib/servers/collector.js';
import { createSnapshotStore } from '../lib/servers/snapshot-store.js';
import { createAuditRateLimiter } from '../lib/projects/ssh-match.js';

const INSTANCE_ID = '0123456789abcdef';
const KEY = fakeKey(41, 'cretli-audit');

function registry(hosts) {
  const state = { hosts };
  return {
    state,
    list: () => [{ id: 'p', environments: [{ id: 'e', hosts: state.hosts }] }],
    ensureInstanceId: () => INSTANCE_ID,
  };
}

function setup(hosts, { fromAddresses = [] } = {}) {
  const dirs = layout();
  const projectStore = registry(hosts);
  const auditStore = createServerAuditStore({ dataDir: dirs.dataDir });
  const key = { current: { name: `cretli-audit-${INSTANCE_ID}`, fingerprint: KEY.fingerprint, publicKey: KEY.publicKey } };
  const installer = createInstallerService({ projectStore, auditStore, auditKey: { current: () => key.current }, dataDir: dirs.dataDir });
  if (fromAddresses.length) installer.setSettings({ fromAddresses });
  return { dirs, projectStore, auditStore, installer, key };
}

/**
 * Run the argument parsing and line building of the rendered installer (no
 * root, nothing written) and return the managed authorized_keys line.
 * @param {string} script - rendered install.sh
 * @param {string[]} args
 */
function managedLine(script, args, dir) {
  const head = script.slice(0, script.indexOf('work=$("$BIN_MKTEMP"'))
    .split('\n').filter((line) => !line.includes('"$BIN_ID" -u')).join('\n');
  const file = path.join(dir, 'line.sh');
  fs.writeFileSync(file, `${head}\nprintf '%s\\n' "$managed_line"\n`);
  return execFileSync('/bin/sh', [file, ...args], { encoding: 'utf8' }).trim();
}

const byIdentity = (packages) => Object.fromEntries(packages.map((p) => [p.identity, p]));

test('installer: empty fromAddresses → no package; the button reason is reported', async (t) => {
  const s = setup([{ id: 'web', alias: 'web', hostname: 'web.example.com', port: 22 }]);
  t.after(() => s.dirs.cleanup());
  const status = s.installer.status('web');
  assert.equal(status.packages.length, 1);
  assert.equal(status.packages[0].state, 'blocked');
  assert.deepEqual(status.packages[0].blocked, [{ reason: 'from-addresses-empty', hostId: 'web' }]);
  const generated = s.installer.generate('web');
  assert.equal(generated.packages[0].state, 'blocked');
  assert.equal('files' in generated.packages[0], false);
  assert.equal('bundle' in generated.packages[0], false);
  assert.deepEqual(s.auditStore.read().packages, {}, 'nothing recorded');
});

test('installer: setting validation (addresses and CIDRs only)', () => {
  assert.deepEqual(normalizeFromAddresses([' 198.51.100.7 ', '10.0.0.0/8', '2001:db8::/48', '198.51.100.7']), ['198.51.100.7', '10.0.0.0/8', '2001:db8::/48']);
  for (const bad of [['example.com'], ['10.0.0.1/33'], ['300.1.1.1'], ['1.2.3.4,5.6.7.8'], ['"1.2.3.4"'], [''], [7], 'x']) {
    assert.throws(() => normalizeFromAddresses(bad), /serverAuditFromInvalid/, JSON.stringify(bad));
  }
  assert.throws(() => normalizeFromAddresses(Array.from({ length: 21 }, (_, i) => `10.0.0.${i}`)), /serverAuditFromInvalid/);
});

test('installer: generated package contains the audit public key and from= from the settings', async (t) => {
  const s = setup([{ id: 'web', alias: 'web', hostname: 'web.example.com', port: 22 }], { fromAddresses: ['198.51.100.7', '2001:db8::/48'] });
  t.after(() => s.dirs.cleanup());
  assert.equal(s.installer.status('web').packages[0].state, 'new');
  const out = s.installer.generate('web');
  const [pkg] = out.packages;
  assert.equal(pkg.state, 'current');
  assert.deepEqual(pkg.args, ['--target', '--from', '198.51.100.7', '--from', '2001:db8::/48']);
  assert.equal(pkg.command, 'sh install.sh --target --from 198.51.100.7 --from 2001:db8::/48');
  const install = pkg.files.find((f) => f.name === 'install.sh');
  assert.ok(install.content.includes(`PUBLIC_KEY='${KEY.publicKey}'`));
  assert.ok(install.content.includes(`INSTANCE_ID='${INSTANCE_ID}'`));
  assert.ok(!install.content.includes('@PUBLIC_KEY@') && !install.content.includes('@INSTANCE_ID@'));
  assert.deepEqual(pkg.files.map((f) => f.name), ['install.sh', 'cretli-agent', 'root-helper', 'uninstall.sh', 'cretli-ops', 'ops-helper', 'ops-exec', 'apt-ops-main.conf.in']);
  assert.equal(pkg.files[1].content, fs.readFileSync(path.join(SERVER_AGENT_DIR, 'cretli-agent'), 'utf8'));

  const line = managedLine(install.content, pkg.args, s.dirs.root);
  assert.equal(line, `restrict,from="198.51.100.7,2001:db8::/48",command="/usr/local/bin/cretli-agent" ${KEY.publicKey} cretli-audit-managed:${INSTANCE_ID}`);

  // The bundle is valid sh and extracts byte-identical files.
  const bundle = path.join(s.dirs.root, 'bundle.sh');
  fs.writeFileSync(bundle, pkg.bundle);
  execFileSync('/bin/sh', ['-n', bundle]);
  const extracted = execFileSync('/bin/sh', [bundle], { encoding: 'utf8', env: { ...process.env, TMPDIR: s.dirs.tmpRoot } });
  const dir = /Files are in (\S+)\./.exec(extracted)[1];
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(fs.readFileSync(path.join(dir, 'install.sh'), 'utf8'), install.content);
  assert.ok(extracted.includes(pkg.command.replace('sh install.sh', '')));
});

test('installer: host behind a bastion → two packages; the bastion line has permitopen of the target and command="/bin/false"', async (t) => {
  const hosts = [
    { id: 'bas', alias: 'bas', hostname: 'bastion.example.com', port: 2222, egressAddress: '10.0.0.1' },
    { id: 'db', alias: 'db', hostname: 'DB.internal', port: 22, jumpHostId: 'bas' },
  ];
  const s = setup(hosts, { fromAddresses: ['198.51.100.7'] });
  t.after(() => s.dirs.cleanup());
  const out = byIdentity(s.installer.generate('db').packages);
  assert.deepEqual(Object.keys(out).sort(), ['bastion.example.com:2222', 'db.internal:22']);
  const target = out['db.internal:22'];
  const bastion = out['bastion.example.com:2222'];
  assert.deepEqual(target.args, ['--target', '--from', '10.0.0.1'], 'target behind the bastion trusts the bastion egress address');
  assert.deepEqual(bastion.args, ['--bastion-for', 'DB.internal:22', '--from', '198.51.100.7']);
  const script = bastion.files[0].content;
  assert.equal(
    managedLine(script, bastion.args, s.dirs.root),
    `restrict,port-forwarding,permitopen="DB.internal:22",from="198.51.100.7",command="/bin/false" ${KEY.publicKey} cretli-audit-managed:${INSTANCE_ID}`,
  );
  assert.equal(bastion.jumpReady, false);

  // permitopen uses exactly the HostName the collector writes in its -F config.
  const dirs = s.dirs;
  const identity = path.join(dirs.sshDir, `cretli-audit-${INSTANCE_ID}`);
  const hostKey = fakeKey(7, '');
  fs.writeFileSync(path.join(dirs.sshDir, 'cretli-known_hosts'), `[bastion.example.com]:2222 ${hostKey.publicKey}\nDB.internal ${hostKey.publicKey}\n`);
  let config = '';
  const collector = createServerCollector({
    projectStore: s.projectStore, auditKey: { identityFile: () => identity }, snapshotStore: createSnapshotStore({ dataDir: dirs.dataDir }),
    homeDir: dirs.homeDir, dataDir: dirs.dataDir, tmpRoot: dirs.tmpRoot, limiter: createAuditRateLimiter(),
    onJumpReady: (b, tg) => s.installer.markJumpReady(b, tg),
    runner: async (_cmd, args) => {
      config = fs.readFileSync(args[1], 'utf8');
      return { code: 0, stderr: '', stdout: fs.readFileSync(new URL('./fixtures/servers/snapshot-debian12.json', import.meta.url), 'utf8') };
    },
  });
  assert.equal((await collector.collect('db')).result, 'ok');
  const targetBlock = config.slice(config.indexOf('Host db'));
  const hostName = /HostName (\S+)/.exec(targetBlock)[1];
  assert.equal(`${hostName}:22`, bastion.bastionFor[0]);
  assert.equal(byIdentity(s.installer.status('db').packages)['bastion.example.com:2222'].jumpReady, true, 'audit-jump-ready after a successful connection');
  assert.equal((await collector.collect('bas')).result, 'bastion-only', 'a bastion-only record has no snapshot');
});

test('installer: one package per server identity; a target+bastion host gets --target and two --bastion-for; a third target makes it stale', async (t) => {
  const hosts = [
    { id: 'bas', alias: 'bas', hostname: 'gw.example.com', port: 22, egressAddress: '10.0.0.1' },
    { id: 'gw-plain', alias: 'gw', hostname: 'GW.example.com', port: 22 },
    { id: 't1', alias: 't1', hostname: 'app1.internal', port: 22, jumpHostId: 'bas' },
    { id: 't2', alias: 't2', hostname: 'app2.internal', port: 2200, jumpHostId: 'bas' },
  ];
  const s = setup(hosts, { fromAddresses: ['198.51.100.7'] });
  t.after(() => s.dirs.cleanup());
  const gw = byIdentity(s.installer.generate('t1').packages)['gw.example.com:22'];
  assert.deepEqual(gw.hostIds.sort(), ['bas', 'gw-plain']);
  assert.deepEqual(gw.args, ['--target', '--bastion-for', 'app1.internal:22', '--bastion-for', 'app2.internal:2200', '--from', '198.51.100.7']);
  assert.equal(gw.state, 'current');
  assert.equal(planPackages({ projects: s.projectStore.list(), fromAddresses: ['198.51.100.7'] }).length, 3, 'gw, app1, app2');

  s.projectStore.state.hosts = [...hosts, { id: 't3', alias: 't3', hostname: 'app3.internal', port: 22, jumpHostId: 'bas' }];
  const after = byIdentity(s.installer.status('t1').packages);
  assert.equal(after['gw.example.com:22'].state, 'stale', 'bastion package must be updated on the bastion');
  assert.deepEqual(after['gw.example.com:22'].staleReasons, ['bastion-targets-changed']);
  assert.ok(after['gw.example.com:22'].bastionFor.includes('app3.internal:22'));
  assert.equal(after['app1.internal:22'].state, 'current', 'existing target packages unaffected');
  assert.equal(byIdentity(s.installer.status('t3').packages)['app3.internal:22'].state, 'new');
});

test('installer: from= per path — direct, behind a bastion, both; missing egressAddress blocks the target package; changes mark packages stale', async (t) => {
  const hosts = [
    { id: 'bas', alias: 'bas', hostname: 'gw.example.com', port: 22, egressAddress: '10.0.0.1' },
    { id: 'direct', alias: 'direct', hostname: 'web.example.com', port: 22 },
    { id: 'via', alias: 'via', hostname: 'db.internal', port: 22, jumpHostId: 'bas' },
    // The same server reached directly in one environment and through the bastion in another.
    { id: 'both-direct', alias: 'shop', hostname: 'shop.example.com', port: 22 },
    { id: 'both-via', alias: 'shop-int', hostname: 'shop.example.com', port: 22, jumpHostId: 'bas' },
  ];
  const s = setup(hosts, { fromAddresses: ['198.51.100.7'] });
  t.after(() => s.dirs.cleanup());
  const plans = byIdentity(planPackages({ projects: s.projectStore.list(), fromAddresses: ['198.51.100.7'] }));
  assert.deepEqual(plans['web.example.com:22'].from, ['198.51.100.7']);
  assert.deepEqual(plans['db.internal:22'].from, ['10.0.0.1']);
  assert.deepEqual(plans['shop.example.com:22'].from, ['10.0.0.1', '198.51.100.7']);
  assert.deepEqual(plans['shop.example.com:22'].hostIds, ['both-direct', 'both-via']);
  assert.deepEqual(plans['gw.example.com:22'].bastionFor, ['db.internal:22', 'shop.example.com:22']);

  for (const id of ['direct', 'via', 'both-via']) s.installer.generate(id);
  // Changing the bastion egress address marks the packages of its targets stale.
  s.projectStore.state.hosts = hosts.map((h) => (h.id === 'bas' ? { ...h, egressAddress: '10.0.0.2' } : h));
  assert.equal(byIdentity(s.installer.status('via').packages)['db.internal:22'].state, 'stale');
  assert.deepEqual(byIdentity(s.installer.status('via').packages)['db.internal:22'].staleReasons, ['from-changed']);
  assert.equal(byIdentity(s.installer.status('both-via').packages)['shop.example.com:22'].state, 'stale');
  assert.equal(byIdentity(s.installer.status('via').packages)['gw.example.com:22'].state, 'current', 'bastion package unaffected');
  assert.equal(s.installer.status('direct').packages[0].state, 'current');
  // Changing fromAddresses marks directly reached packages (and the bastion) stale.
  s.installer.setSettings({ fromAddresses: ['198.51.100.8'] });
  assert.equal(s.installer.status('direct').packages[0].state, 'stale');
  assert.equal(byIdentity(s.installer.status('via').packages)['gw.example.com:22'].state, 'stale');

  // No egressAddress on the bastion → no package for the target behind it.
  s.projectStore.state.hosts = hosts.map((h) => (h.id === 'bas' ? { ...h, egressAddress: undefined } : h));
  const blocked = byIdentity(s.installer.generate('via').packages);
  assert.equal(blocked['db.internal:22'].state, 'blocked');
  assert.deepEqual(blocked['db.internal:22'].blocked, [{ reason: 'bastion-egress-missing', hostId: 'bas' }]);
  assert.equal('files' in blocked['db.internal:22'], false);
  assert.ok(blocked['gw.example.com:22'].files, 'the bastion package itself is still generated');
});

test('installer: key rotation marks generated packages stale; identity helpers', async (t) => {
  const s = setup([{ id: 'web', alias: 'web', hostname: 'Web.Example.com', port: 2222 }], { fromAddresses: ['198.51.100.7'] });
  t.after(() => s.dirs.cleanup());
  s.installer.generate('web');
  const next = fakeKey(42);
  s.key.current = { name: 'n', fingerprint: next.fingerprint, publicKey: next.publicKey };
  const [pkg] = s.installer.status('web').packages;
  assert.equal(pkg.state, 'stale');
  assert.deepEqual(pkg.staleReasons, ['key-rotated']);
  assert.equal(serverIdentity({ hostname: 'Web.Example.com', port: 2222 }), 'web.example.com:2222');
  assert.equal(permitOpenDest({ hostname: '2001:db8::5', port: 22 }), '[2001:db8::5]:22');
  assert.equal(permitOpenDest({ hostname: 'under_score', port: 22 }), null);
  s.key.current = null;
  assert.throws(() => s.installer.generate('web'), /auditKeyMissing/);
  assert.throws(() => s.installer.status('nope'), /sshHostUnknown/);
});

test('installer ops package supplies a public key file and tracks operations key rotation', () => {
  const dirs = layout();
  try {
    let ops = { publicKey: fakeKey(8).publicKey, fingerprint: fakeKey(8).fingerprint };
    const installer = createInstallerService({ projectStore: { ...stubProjectStore([{ id: 'web', alias: 'web', hostname: 'example.com', port: 22 }]), ensureInstanceId: () => '0123456789abcdef' },
      dataDir: dirs.dataDir, auditKey: { current: () => ({ publicKey: fakeKey(7).publicKey, fingerprint: fakeKey(7).fingerprint }) }, opsKey: { current: () => ops } });
    installer.setSettings({ fromAddresses: ['192.0.2.1'] });
    const pkg = installer.generate('web', { withOps: true }).packages[0];
    assert.ok(pkg.files.some((file) => file.name === 'ops.pub' && file.content.trim() === ops.publicKey));
    assert.deepEqual(pkg.args.slice(-3), ['--with-ops', '--ops-key', 'ops.pub']);
    assert.equal(installer.status('web').packages[0].state, 'current');
    ops = { publicKey: fakeKey(9).publicKey, fingerprint: fakeKey(9).fingerprint };
    assert.equal(installer.status('web').packages[0].state, 'stale');
  } finally { dirs.cleanup(); }
});
