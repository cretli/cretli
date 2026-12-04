import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { layout } from './projects-ssh-helpers.js';
import { createOpsKeyService, verifyApproval, signatureFingerprint } from '../lib/servers/ops-key.js';
import { opsProcess, opsEnvironment, supportsOps } from '../lib/servers/ops-runner.js';

const available = spawnSync('ssh', ['-V']).status === 0 && spawnSync('ssh-keygen', ['-l', '-f', '/dev/null'], { input: '\n' }).error === undefined;
test('real encrypted key creation, signing, wrong password, rotation and no plaintext persistence', { skip: !available }, async () => {
  const dirs = layout();
  const secret = 'test-only-super-secret-123'; const calls = [];
  const runner = async (cmd, args, opts = {}) => {
    assert.ok(!JSON.stringify(args).includes(secret)); assert.ok(!JSON.stringify(opsEnvironment()).includes(secret));
    calls.push({ cmd, args }); return opsProcess(cmd, args, opts);
  };
  const projectStore = { ensureInstanceId: () => '0123456789abcdef' };
  const key = createOpsKeyService({ projectStore, dataDir: dirs.dataDir, homeDir: dirs.homeDir, runner });
  try {
    await assert.rejects(key.generate('short'), { code: 'ops-key-passphrase' });
    const record = await key.generate(secret); assert.equal(record.role, 'ops');
    assert.equal(fs.statSync(key.identityFile()).mode & 0o777, 0o600);
    assert.notEqual(spawnSync('ssh-keygen', ['-y', '-P', '', '-f', key.identityFile()]).status, 0);
    const count = calls.length; await assert.rejects(key.generate(secret), { code: 'ops-key-exists' }); assert.equal(calls.length, count);
    const op = { id: 'op', instanceId: projectStore.ensureInstanceId(), hostId: 'web', verb: 'restart', arg: 'nginx.service', expiresAt: '2026-11-30T00:00:00Z' };
    op.approval = await key.sign(op, secret);
    assert.equal(signatureFingerprint(op.approval.signature), record.fingerprint);
    assert.equal(await verifyApproval(op, [record.fingerprint]), true);
    assert.equal(await verifyApproval({ ...op, arg: 'evil.service' }, [record.fingerprint]), false);
    await assert.rejects(key.sign(op, 'wrong-passphrase-123'), { code: 'ops-key-passphrase' });
    const next = await key.generate(secret, true); assert.equal(next.retiredFingerprints[0].fingerprint, record.fingerprint);
    for (const root of [dirs.dataDir, dirs.sshDir]) for (const file of fs.readdirSync(root)) {
      const full = path.join(root, file); if (fs.statSync(full).isFile()) assert.ok(!fs.readFileSync(full, 'utf8').includes(secret), full);
    }
    // A key replaced by an unencrypted pair must never be used for operations.
    const file = key.identityFile(); fs.unlinkSync(file); fs.unlinkSync(`${file}.pub`);
    assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file]).status, 0);
    await assert.rejects(key.assertEncrypted(), { code: 'ops-key-not-encrypted' });
  } finally { dirs.cleanup(); }
});
test('environment strips agent socket and requires supported OpenSSH', () => {
  const env = opsEnvironment(); assert.equal(env.SSH_ASKPASS_REQUIRE, 'force'); assert.equal(env.SSH_AUTH_SOCK, undefined);
  assert.equal(supportsOps('OpenSSH_8.3p1'), false); assert.equal(supportsOps('OpenSSH_8.4p1'), true); assert.equal(supportsOps('OpenSSH_10.2p1'), true);
});

test('real process receives one password line followed by EOF, force askpass and no agent socket', async () => {
  const result = await opsProcess(process.execPath, ['-e', "let bytes=0; process.stdin.on('data', b=>bytes+=b.length); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({bytes,force:process.env.SSH_ASKPASS_REQUIRE,socket:!!process.env.SSH_AUTH_SOCK})));"], { input: 'test-only-secret\n' });
  assert.equal(result.code, 0); assert.deepEqual(JSON.parse(result.stdout), { bytes: 17, force: 'force', socket: false });
});

test('auth deadline ends at the first response byte before the delayed final SSH response', async () => {
  const script = "process.stdout.write(' '); setTimeout(()=>process.stdout.write(JSON.stringify({state:'done'})), 350);";
  const result = await opsProcess(process.execPath, ['-e', script], { authTimeoutMs: 100, timeoutMs: 1000, input: 'test-only-secret\\n' });
  assert.equal(result.timedOut, false);
  assert.deepEqual(JSON.parse(result.stdout), { state: 'done' });
});

test('reading the passphrase alone does not clear the authentication deadline', async () => {
  const script = "process.stderr.write('CRETLI_ASKPASS_READ\\n'); setTimeout(()=>process.stdout.write('late'), 2000);";
  const result = await opsProcess(process.execPath, ['-e', script], { authTimeoutMs: 200, timeoutMs: 5000 });
  assert.equal(result.timedOut, true); assert.equal(result.askpassRead, true); assert.equal(result.stdout, '');
});

test('auth deadline still kills a process that never reaches askpass', async () => {
  const result = await opsProcess(process.execPath, ['-e', "setTimeout(()=>process.stdout.write('late'), 2000);"], { authTimeoutMs: 100, timeoutMs: 5000 });
  assert.equal(result.timedOut, true); assert.equal(result.askpassRead, false); assert.equal(result.stdout, '');
});
