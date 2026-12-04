import { createOpsKeyService } from '../lib/servers/ops-key.js';
import { opsProcess } from '../lib/servers/ops-runner.js';
// SSH boundary integration tests for scripts/server-agent (stage 4a audit
// access and stage 7a operations).
//
// Builds a Debian 12 image with OpenSSH, starts a bastion, a target and a
// client container on an internal network, installs the real scripts and
// checks the boundary end to end. Needs Docker or Podman plus network access
// for the image build, so it runs only with CRETLI_SERVER_AGENT_IT=1; otherwise
// it is skipped with a warning (the same scenario is the manual checklist in
// scripts/server-agent/README.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate } from './fixtures/server-agent/schema-validator.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = path.join(repoRoot, 'scripts/server-agent');
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const IMAGE = 'cretli-server-agent-it:debian12';

function findEngine() {
  for (const name of ['docker', 'podman']) {
    const r = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', env: { PATH: SYSTEM_PATH } });
    if (r.status !== 0) continue;
    const bin = r.stdout.trim();
    if (spawnSync(bin, ['info'], { stdio: 'ignore', timeout: 20000 }).status === 0) return bin;
  }
  return null;
}

const enabled = process.env.CRETLI_SERVER_AGENT_IT === '1';
const engine = enabled ? findEngine() : null;
const skipReason = !enabled
  ? 'set CRETLI_SERVER_AGENT_IT=1 to run the container boundary test'
  : !engine ? 'neither Docker nor Podman is available' : '';
if (skipReason) console.warn(`warning: skipping tests/server-agent-integration.test.js: ${skipReason}`);

function dk(args, { input, check = true, timeout = 120000 } = {}) {
  const p = spawnSync(engine, args, { encoding: 'utf8', input, timeout, maxBuffer: 64 * 1024 * 1024 });
  if (check && p.status !== 0) throw new Error(`${engine} ${args.join(' ')} failed (${p.status}): ${p.stderr}`);
  return p;
}

const DOCKERFILE = `FROM debian:12
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      openssh-server openssh-client sudo iproute2 procps ca-certificates \\
 && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd
# No systemd in the container: "reload" sends SIGHUP to the listening sshd.
RUN printf '#!/bin/sh\\nexec pkill -HUP -o -x sshd\\n' > /usr/bin/systemctl && chmod 0755 /usr/bin/systemctl
CMD ["/usr/sbin/sshd", "-D", "-e"]
`;

test('server-agent SSH boundary in Debian 12 containers', { skip: skipReason || false, timeout: 15 * 60 * 1000 }, (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-agent-it-'));
  const suffix = Math.random().toString(36).slice(2, 8);
  const net = `cretli-agent-it-${suffix}`;
  const names = { bastion: `cretli-it-bastion-${suffix}`, target: `cretli-it-target-${suffix}`, client: `cretli-it-client-${suffix}` };
  t.after(() => {
    for (const name of Object.values(names)) dk(['rm', '-f', name], { check: false });
    dk(['network', 'rm', net], { check: false });
    fs.rmSync(work, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(work, 'Dockerfile'), DOCKERFILE);
  dk(['build', '-q', '-t', IMAGE, work], { timeout: 10 * 60 * 1000 });
  dk(['network', 'create', '--internal', net]);
  for (const name of Object.values(names)) dk(['run', '-d', '--name', name, '--network', net, IMAGE]);
  const ip = Object.fromEntries(Object.entries(names).map(([role, name]) => [role,
    dk(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name]).stdout.trim()]));
  for (const value of Object.values(ip)) assert.match(value, /^\d+\.\d+\.\d+\.\d+$/);

  const exec = (role, script, opts) => dk(['exec', '-i', names[role], 'sh', '-c', script], opts);

  // Audit key and installer package.
  const keyFile = path.join(work, 'audit_key');
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', keyFile]).status, 0);
  const pub = fs.readFileSync(`${keyFile}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
  const pkg = path.join(work, 'pkg');
  fs.mkdirSync(pkg);
  fs.writeFileSync(path.join(pkg, 'install.sh'), fs.readFileSync(path.join(scriptsDir, 'install.sh.tmpl'), 'utf8')
    .replaceAll('@PUBLIC_KEY@', pub).replaceAll('@INSTANCE_ID@', 'it-1'));
  for (const f of ['cretli-agent', 'root-helper', 'uninstall.sh']) fs.copyFileSync(path.join(scriptsDir, f), path.join(pkg, f));
  for (const role of ['bastion', 'target']) dk(['cp', pkg, `${names[role]}:/root/pkg`]);

  // Client: private key and ProxyJump configuration.
  dk(['cp', keyFile, `${names.client}:/root/audit_key`]);
  exec('client', [
    'chmod 0600 /root/audit_key && mkdir -p /root/.ssh && cat > /root/.ssh/config <<EOF',
    'Host *',
    '  User cretli-audit',
    '  IdentityFile /root/audit_key',
    '  IdentitiesOnly yes',
    '  StrictHostKeyChecking no',
    '  UserKnownHostsFile /dev/null',
    '  LogLevel ERROR',
    '  BatchMode yes',
    '  ConnectTimeout 10',
    'EOF',
  ].join('\n'));

  // Install: bastion allows only forwarding to the target; the target accepts the key only from the bastion.
  let p = exec('bastion', `cd /root/pkg && sh install.sh --bastion-for ${ip.target}:22 --from ${ip.client}`, { check: false });
  assert.equal(p.status, 0, p.stderr);
  p = exec('target', `cd /root/pkg && sh install.sh --target --from ${ip.bastion}`, { check: false });
  assert.equal(p.status, 0, p.stderr);

  // A user with a known key and a user whose authorized_keys points at /etc/shadow.
  const known = path.join(work, 'known');
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'known', '-f', known]).status, 0);
  const knownPub = fs.readFileSync(`${known}.pub`, 'utf8').trim();
  const knownFp = spawnSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', `${known}.pub`], { encoding: 'utf8' }).stdout.split(' ')[1];
  exec('target', [
    'useradd -m -s /bin/bash alice && mkdir -p /home/alice/.ssh',
    `printf '%s\\n' '${knownPub}' > /home/alice/.ssh/authorized_keys && chown -R alice: /home/alice/.ssh`,
    'useradd -m -s /bin/bash mallory && mkdir -p /home/mallory/.ssh',
    'ln -s /etc/shadow /home/mallory/.ssh/authorized_keys && chown -h -R mallory: /home/mallory/.ssh',
  ].join('\n'));

  const ssh = (args, timeout = 60000) => exec('client', `timeout 30 ssh ${args}`, { check: false, timeout });
  const viaBastion = `-J cretli-audit@${ip.bastion} cretli-audit@${ip.target}`;

  // 1. snapshot through the bastion.
  p = ssh(`${viaBastion} snapshot`);
  assert.equal(p.status, 0, p.stderr);
  const snapshot = JSON.parse(p.stdout);
  const schema = JSON.parse(fs.readFileSync(path.join(scriptsDir, 'snapshot.schema.json'), 'utf8'));
  assert.deepEqual(validate(schema, snapshot), [], 'real snapshot matches the schema');
  assert.equal(snapshot.sshd.status, 'ok');
  assert.ok(snapshot.ports.listening.some((l) => l.port === 22 && l.process === 'sshd'), 'sshd listening port reported');
  assert.equal(snapshot.schemaVersion, 2);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.os.id, 'debian');
  const accounts = Object.fromEntries(snapshot.authorizedKeys.accounts.map((a) => [a.user, a]));
  assert.equal(accounts.alice.files[0].keys[0].fingerprint, knownFp, 'known key appears with its fingerprint');
  assert.equal(accounts.mallory.files[0].status, 'unreadable', 'symlink to /etc/shadow gives no content');
  const shadowRoot = exec('target', 'awk -F: \'$1 == "root" { print $2 }\' /etc/shadow').stdout.trim();
  if (shadowRoot.length > 3) assert.ok(!p.stdout.includes(shadowRoot), 'shadow content never appears');
  assert.ok(!p.stdout.includes(pub.split(' ')[1]), 'key material never appears');

  // 2. -W to a destination outside permitopen is refused.
  p = ssh(`-W ${ip.client}:22 cretli-audit@${ip.bastion} </dev/null`);
  assert.notEqual(p.status, 0, 'forwarding outside permitopen must fail');

  // 3. Remote TCP and Unix socket forwarding are refused.
  p = ssh(`-N -o ExitOnForwardFailure=yes -R 0:127.0.0.1:22 cretli-audit@${ip.bastion}`);
  assert.ok(p.status !== 0 && p.status !== 124, `remote TCP forwarding refused (exit ${p.status})`);
  p = ssh(`-N -o ExitOnForwardFailure=yes -R /tmp/cretli-it.sock:127.0.0.1:22 cretli-audit@${ip.bastion}`);
  assert.ok(p.status !== 0 && p.status !== 124, `remote Unix socket forwarding refused (exit ${p.status})`);

  // 4. Arbitrary commands on the bastion run /bin/false only.
  p = ssh(`cretli-audit@${ip.bastion} id`);
  assert.notEqual(p.status, 0);
  assert.doesNotMatch(p.stdout, /uid=/);

  // 5. Injection through SSH_ORIGINAL_COMMAND is rejected by the real wrapper.
  p = ssh(`${viaBastion} "'snapshot; id'"`);
  assert.equal(p.status, 2, p.stderr);
  assert.equal(p.stdout.trim(), '{"error":"bad-request"}');

  // 6. A Match block changes sshdConfigFilesHash and matchBlocks.
  exec('target', "printf 'Match User alice\\n    AuthorizedKeysFile /other/%%u\\n' > /etc/ssh/sshd_config.d/60-it.conf && sshd -t && pkill -HUP -o -x sshd");
  p = ssh(`${viaBastion} snapshot`);
  assert.equal(p.status, 0, p.stderr);
  const after = JSON.parse(p.stdout);
  assert.equal(after.sshd.matchBlocks, true);
  assert.notEqual(after.sshd.sshdConfigFilesHash, snapshot.sshd.sshdConfigFilesHash);

  // 7. A target installed with from= of the client (not the bastion) refuses the bastion path.
  p = exec('target', `cd /root/pkg && sh install.sh --target --from ${ip.client}`, { check: false });
  assert.equal(p.status, 0, p.stderr);
  p = ssh(`${viaBastion} version`);
  assert.notEqual(p.status, 0, 'connection through the bastion is refused');
  p = ssh(`cretli-audit@${ip.target} version`);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), { version: '1' });

  // 8. Uninstall removes access.
  p = exec('target', 'cd /root/pkg && sh uninstall.sh', { check: false });
  assert.equal(p.status, 0, p.stderr);
  p = ssh(`cretli-audit@${ip.target} version`);
  assert.notEqual(p.status, 0);
});

// ---------------------------------------------------------------------------
// Stage 7a: write operations on a Debian 12 target that runs systemd (the
// transient cretli-op-<id> units need it), reached directly from a client.

const SYSTEMD_IMAGE = 'cretli-server-agent-it:debian12-systemd';
const SYSTEMD_DOCKERFILE = `FROM debian:12
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
      systemd systemd-sysv dbus openssh-server openssh-client sudo unattended-upgrades procps iproute2 ca-certificates \\
 && rm -rf /var/lib/apt/lists/* \\
 && systemctl enable ssh \\
 && systemctl mask getty@tty1.service console-getty.service apt-daily.timer apt-daily-upgrade.timer
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`;

const uuid = () => crypto.randomUUID();

test('server-agent operations (cretli-ops) in a Debian 12 container with systemd', { skip: skipReason || false, timeout: 20 * 60 * 1000 }, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-ops-it-'));
  const suffix = Math.random().toString(36).slice(2, 8);
  const net = `cretli-ops-it-${suffix}`;
  const names = { target: `cretli-ops-it-target-${suffix}`, client: `cretli-ops-it-client-${suffix}` };
  t.after(() => {
    for (const name of Object.values(names)) dk(['rm', '-f', name], { check: false });
    dk(['network', 'rm', net], { check: false });
    fs.rmSync(work, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(work, 'client-image'));
  fs.writeFileSync(path.join(work, 'client-image/Dockerfile'), DOCKERFILE);
  dk(['build', '-q', '-t', IMAGE, path.join(work, 'client-image')], { timeout: 10 * 60 * 1000 });
  fs.mkdirSync(path.join(work, 'systemd-image'));
  fs.writeFileSync(path.join(work, 'systemd-image/Dockerfile'), SYSTEMD_DOCKERFILE);
  dk(['build', '-q', '-t', SYSTEMD_IMAGE, path.join(work, 'systemd-image')], { timeout: 10 * 60 * 1000 });
  dk(['network', 'create', '--internal', net]);
  dk(['run', '-d', '--name', names.target, '--network', net, '--privileged', '--cgroupns=private',
    '--tmpfs', '/run', '--tmpfs', '/run/lock', SYSTEMD_IMAGE]);
  dk(['run', '-d', '--name', names.client, '--network', net, IMAGE]);
  const ip = Object.fromEntries(Object.entries(names).map(([role, name]) => [role,
    dk(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name]).stdout.trim()]));
  const exec = (role, script, opts) => dk(['exec', '-i', names[role], 'sh', '-c', script], opts);
  let p = exec('target', 'timeout 90 systemctl is-system-running --wait', { check: false, timeout: 120000 });
  assert.match(p.stdout, /running|degraded/, `systemd booted: ${p.stdout}`);

  // Host APT configuration that the operation must override: automatic reboot
  // and an extra origin. No network: the Debian sources are removed, so there
  // are no pending patches.
  exec('target', [
    'rm -f /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list',
    "printf '%s\\n' 'Unattended-Upgrade::Automatic-Reboot \"true\";' 'Unattended-Upgrade::Origins-Pattern { \"origin=Example,label=Extra\"; };' 'Unattended-Upgrade::Allowed-Origins { \"Example:extra\"; };' >> /etc/apt/apt.conf.d/50unattended-upgrades",
    // Test units: a quick one, a slow one (12 s start, counts its starts), one not
    // on the list and a delayed one (35 s start, longer than the 30 s askpass
    // authentication deadline) that is only started by the encrypted-key run.
    "printf '[Service]\\nExecStartPre=/bin/sleep 35\\nExecStart=/bin/sleep infinity\\nTimeoutStartSec=90\\n' > /etc/systemd/system/cretli-it-delay.service",
    "printf '[Service]\\nExecStart=/bin/sleep infinity\\n' > /etc/systemd/system/cretli-it-fast.service",
    "printf '[Service]\\nExecStart=/bin/sleep infinity\\n' > /etc/systemd/system/cretli-it-other.service",
    "printf '[Service]\\nExecStartPre=/bin/sh -c \"echo x >> /var/tmp/slow-starts; sleep 12\"\\nExecStart=/bin/sleep infinity\\nTimeoutStartSec=60\\n' > /etc/systemd/system/cretli-it-slow.service",
    'systemctl daemon-reload && systemctl start cretli-it-fast cretli-it-other cretli-it-slow',
  ].join('\n'), { timeout: 60000 });
  assert.equal(exec('target', 'wc -l < /var/tmp/slow-starts').stdout.trim(), '1');

  // Keys and package.
  const auditKey = path.join(work, 'audit_key');
  const opsKey = path.join(work, 'ops_key');
  for (const k of [auditKey, opsKey]) assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', k]).status, 0);
  const auditPub = fs.readFileSync(`${auditKey}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
  const opsFp = spawnSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', `${opsKey}.pub`], { encoding: 'utf8' }).stdout.split(' ')[1];
  const pkg = path.join(work, 'pkg');
  fs.mkdirSync(pkg);
  fs.writeFileSync(path.join(pkg, 'install.sh'), fs.readFileSync(path.join(scriptsDir, 'install.sh.tmpl'), 'utf8')
    .replaceAll('@PUBLIC_KEY@', auditPub).replaceAll('@INSTANCE_ID@', 'it-1'));
  for (const f of ['cretli-agent', 'root-helper', 'uninstall.sh', 'cretli-ops', 'ops-helper', 'ops-exec', 'apt-ops-main.conf.in']) {
    fs.copyFileSync(path.join(scriptsDir, f), path.join(pkg, f));
  }
  fs.copyFileSync(`${opsKey}.pub`, path.join(pkg, 'ops.pub'));
  dk(['cp', pkg, `${names.target}:/root/pkg`]);
  dk(['cp', auditKey, `${names.client}:/root/audit_key`]);
  dk(['cp', opsKey, `${names.client}:/root/ops_key`]);
  exec('client', [
    'chmod 0600 /root/audit_key /root/ops_key && mkdir -p /root/.ssh && cat > /root/.ssh/config <<EOF',
    'Host *',
    '  IdentitiesOnly yes',
    '  StrictHostKeyChecking no',
    '  UserKnownHostsFile /dev/null',
    '  LogLevel ERROR',
    '  BatchMode yes',
    '  ConnectTimeout 10',
    'EOF',
  ].join('\n'));

  p = exec('target', `cd /root/pkg && sh install.sh --target --from ${ip.client} --with-ops --ops-key /root/pkg/ops.pub`, { check: false });
  assert.equal(p.status, 0, p.stderr);
  exec('target', "printf 'cretli-it-fast.service\\ncretli-it-slow.service\\n' > /etc/cretli-agent/restart-units");

  const ssh = (key, user, command, timeout = 120000) =>
    exec('client', `ssh -i /root/${key}_key ${user}@${ip.target} ${command}`, { check: false, timeout });
  // Exercise the actual local askpass/SSH transport with an encrypted key.
  // The container's managed key is restored before the existing boundary tests.
  const localHome = path.join(work, 'local-home');
  const keyService = createOpsKeyService({ projectStore: { ensureInstanceId: () => '0123456789abcdef' }, homeDir: localHome, dataDir: path.join(work, 'local-state') });
  const passphrase = 'integration-only-passphrase';
  const encrypted = await keyService.generate(passphrase);
  fs.writeFileSync(path.join(pkg, 'encrypted.pub'), encrypted.publicKey + '\n');
  dk(['cp', path.join(pkg, 'encrypted.pub'), `${names.target}:/root/pkg/encrypted.pub`]);
  exec('target', 'cd /root/pkg && sh install.sh --target --from 0.0.0.0/0 --with-ops --ops-key /root/pkg/encrypted.pub');
  const knownHosts = path.join(work, 'local-known-hosts');
  const scanned = spawnSync('ssh-keyscan', ['-T', '5', ip.target], { encoding: 'utf8', timeout: 10000 });
  assert.equal(scanned.status, 0, scanned.stderr); fs.writeFileSync(knownHosts, scanned.stdout, { mode: 0o600 });
  const config = path.join(work, 'local-config');
  fs.writeFileSync(config, `Host ops-target
  HostName ${ip.target}
  User cretli-ops
  IdentityFile ${keyService.identityFile()}
  IdentityAgent none
  IdentitiesOnly yes
  PreferredAuthentications publickey
  BatchMode no
  NumberOfPasswordPrompts 1
  StrictHostKeyChecking yes
  UserKnownHostsFile ${knownHosts}
  ConnectTimeout 5
`, { mode: 0o600 });
  const encryptedId = uuid();
  const args = ['-F', config, '--', 'ops-target', 'restart', encryptedId, 'it-1', 'cretli-it-fast.service'];
  let real = await opsProcess('ssh', args, { input: `${passphrase}\n`, timeoutMs: 30000 });
  assert.equal(real.code, 0, JSON.stringify(real)); assert.equal(JSON.parse(real.stdout).state, 'done');
  // Regression R1A1-F1: cretli-ops signals authentication before the final JSON,
  // so an operation longer than the 30 s deadline must survive with the same
  // runner parameters as production (ops-transport: authTimeoutMs 30 s).
  exec('target', "printf 'cretli-it-fast.service\\ncretli-it-slow.service\\ncretli-it-delay.service\\n' > /etc/cretli-agent/restart-units");
  const delayId = uuid();
  const delayStarted = Date.now();
  real = await opsProcess('ssh', [...args.slice(0, 5), delayId, 'it-1', 'cretli-it-delay.service'], { input: `${passphrase}\n`, timeoutMs: 120000, authTimeoutMs: 30000 });
  assert.ok(Date.now() - delayStarted > 30000, 'the delayed operation outlived the authentication deadline');
  assert.equal(real.timedOut, false, JSON.stringify(real)); assert.equal(real.code, 0, JSON.stringify(real));
  assert.equal(real.askpassRead, true);
  assert.equal(real.stdout[0], ' ', 'the installed wrapper emits its initial response byte');
  assert.equal(JSON.parse(real.stdout).state, 'done', real.stdout);
  real = await opsProcess('ssh', [...args.slice(0, 5), uuid(), ...args.slice(6)], { input: 'incorrect-passphrase\n', timeoutMs: 30000 });
  assert.notEqual(real.code, 0); assert.equal(real.timedOut, false); assert.equal(real.askpassRead, true);
  fs.writeFileSync(knownHosts, '', { mode: 0o600 });
  real = await opsProcess('ssh', args, { input: `${passphrase}\n`, timeoutMs: 30000 });
  assert.equal(real.hostKeyError, true); assert.equal(real.askpassRead, false);
  exec('target', `cd /root/pkg && sh install.sh --target --from ${ip.client} --with-ops --ops-key /root/pkg/ops.pub`);
  exec('target', "printf 'cretli-it-fast.service\\ncretli-it-slow.service\\n' > /etc/cretli-agent/restart-units");

  const ops = (command, timeout) => ssh('ops', 'cretli-ops', command, timeout);
  const audit = (command) => ssh('audit', 'cretli-audit', command);

  // 1. security-upgrade: no pending patches -> done with an empty list.
  const upgradeId = uuid();
  p = ops(`security-upgrade ${upgradeId} it-1`, 15 * 60 * 1000);
  assert.equal(p.status, 0, p.stderr + p.stdout);
  let out = JSON.parse(p.stdout);
  assert.equal(out.state, 'done', p.stdout);
  assert.deepEqual(out.result, { updatedPackages: [], rebootRequired: false });

  // 2. The generated configuration: Automatic-Reboot false and only the
  // security origin, although the host config sets true and adds origins.
  p = exec('target', 'apt-config dump');
  assert.match(p.stdout, /Unattended-Upgrade::Automatic-Reboot "true";/, 'the host configuration itself enables reboots');
  assert.match(p.stdout, /origin=Example,label=Extra/);
  p = exec('target', 'APT_CONFIG=/etc/cretli-agent/apt-ops.conf apt-config dump');
  assert.match(p.stdout, /Unattended-Upgrade::Automatic-Reboot "false";/);
  for (const k of ['Remove-Unused-Dependencies', 'Remove-New-Unused-Dependencies', 'Remove-Unused-Kernel-Packages']) {
    assert.match(p.stdout, new RegExp(`Unattended-Upgrade::${k} "false";`));
  }
  const origins = p.stdout.split('\n').filter((l) => /^Unattended-Upgrade::(Origins-Pattern|Allowed-Origins):: /.test(l));
  assert.deepEqual(origins, ['Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";']);
  p = exec('target', 'APT_CONFIG=/etc/cretli-agent/apt-ops.conf unattended-upgrade --dry-run --debug 2>&1', { check: false, timeout: 300000 });
  const allowed = p.stdout.split('\n').filter((l) => l.startsWith('Allowed origins are:'));
  assert.deepEqual(allowed, ['Allowed origins are: origin=Debian,codename=bookworm-security,label=Debian-Security'], p.stdout);

  // 3. restart of a listed unit.
  const fastId = uuid();
  p = ops(`restart ${fastId} it-1 cretli-it-fast.service`);
  assert.equal(p.status, 0, p.stderr);
  out = JSON.parse(p.stdout);
  assert.equal(out.state, 'done');
  assert.deepEqual(out.result, { activeState: 'active', subState: 'running' });

  // 4. Killing the SSH session during a slow restart does not stop it; a
  // second operation meanwhile is busy; repeating the id does not repeat it.
  const slowId = uuid();
  p = exec('client', `timeout 4 ssh -i /root/ops_key cretli-ops@${ip.target} restart ${slowId} it-1 cretli-it-slow.service`, { check: false });
  assert.equal(p.status, 124, `the client session was killed (${p.status})`);
  p = ops(`restart ${uuid()} it-1 cretli-it-fast.service`);
  assert.equal(p.status, 3, p.stdout + p.stderr);
  assert.equal(JSON.parse(p.stdout).state, 'busy');
  p = ops(`restart ${slowId} it-1 cretli-it-slow.service`);
  assert.equal(p.status, 0, p.stderr);
  out = JSON.parse(p.stdout);
  assert.equal(out.state, 'done', p.stdout);
  assert.equal(exec('target', 'wc -l < /var/tmp/slow-starts').stdout.trim(), '2', 'exactly one restart happened');
  assert.equal(ops(`restart ${slowId} it-1 cretli-it-slow.service`).stdout, p.stdout, 'a later replay returns the same result');
  assert.equal(exec('target', 'wc -l < /var/tmp/slow-starts').stdout.trim(), '2');

  // 5. Units outside restart-units and everything else are refused.
  for (const command of [`restart ${uuid()} it-1 cretli-it-other.service`, `restart ${uuid()} it-1 ssh.service`, 'snapshot', 'version', 'id', `"'security-upgrade ${uuid()} it-1; id'"`]) {
    p = ops(command);
    assert.equal(p.status, 2, command);
    assert.equal(p.stdout.trim(), '{"error":"bad-request"}', command);
  }

  // 6. Key separation: the audit key cannot log in as cretli-ops and the ops key
  // cannot reach cretli-agent.
  p = ssh('audit', 'cretli-ops', `security-upgrade ${uuid()} it-1`);
  assert.equal(p.status, 255, 'audit key refused for cretli-ops');
  p = ssh('ops', 'cretli-audit', 'snapshot');
  assert.equal(p.status, 255, 'ops key refused for cretli-audit');

  // 7. ops-history and snapshot over the audit key.
  p = audit('ops-history 0');
  assert.equal(p.status, 0, p.stderr);
  const history = JSON.parse(p.stdout);
  const byId = Object.fromEntries(history.map((e) => [e.operationId, e]));
  assert.equal(byId[upgradeId].verb, 'security-upgrade');
  assert.equal(byId[upgradeId].state, 'done');
  assert.equal(byId[slowId].verb, 'restart');
  assert.equal(byId[slowId].arg, 'cretli-it-slow.service');
  assert.equal(byId[fastId].state, 'done');
  assert.ok(history.every((e) => e.unitActive === false));
  assert.equal(byId[encryptedId].state, 'done');
  assert.equal(byId[delayId].state, 'done');
  assert.equal(history.length, 5, 'two encrypted askpass operations plus three lifecycle operations; refused requests leave no record');
  exec('target', "mkdir -p /var/lib/apt/periodic && touch -d '1 hour ago' /var/lib/apt/periodic/update-success-stamp");
  p = audit('snapshot');
  const snap = JSON.parse(p.stdout);
  const schema = JSON.parse(fs.readFileSync(path.join(scriptsDir, 'snapshot.schema.json'), 'utf8'));
  assert.deepEqual(validate(schema, snap), []);
  assert.ok(Number.isInteger(snap.updates.listsAgeSeconds) && snap.updates.listsAgeSeconds >= 3600 && snap.updates.listsAgeSeconds < 3700);
  assert.deepEqual(snap.ops, { installed: true, restartUnits: ['cretli-it-fast.service', 'cretli-it-slow.service'], managedKeyFingerprints: [opsFp], unitStates: { 'cretli-it-fast.service': 'active', 'cretli-it-slow.service': 'active' } });

  // 8. Every request is in the journal as root under the cretli-ops tag.
  p = exec('target', 'journalctl -t cretli-ops _UID=0 -o cat --no-pager');
  for (const id of [upgradeId, fastId, slowId]) assert.match(p.stdout, new RegExp(`op=${id} instance=it-1 .*state=done`));
  assert.match(p.stdout, /state=busy/);

  // 9. Uninstall removes the operations access too.
  p = exec('target', 'cd /root/pkg && sh uninstall.sh', { check: false });
  assert.equal(p.status, 0, p.stderr);
  p = ops(`security-upgrade ${uuid()} it-1`);
  assert.equal(p.status, 255);
  assert.equal(exec('target', 'test -e /var/lib/cretli-agent || test -e /usr/local/bin/cretli-ops || echo gone', { check: false }).stdout.trim(), 'gone');
});
