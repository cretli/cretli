import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ProjectStoreError } from '../projects/validate.js';
import { createSshKeyStore, fingerprintOfBlob, parsePublicKeyLine } from '../projects/ssh-keys.js';
import { withPrivateTmpDir, writePrivateFile } from '../projects/ssh-tmp-config.js';
import { opsProcess, validatePassphrase, requireModernSsh } from './ops-runner.js';

export const approvalPayload = (op) => [op.id, op.instanceId, op.hostId, op.verb, op.arg || '', op.expiresAt].join('|');
// SSHSIG contains the signing public key as its first SSH string after version.
export function signatureFingerprint(signature) {
  try {
    const data = Buffer.from(signature.replace(/-----[^\n]+-----/g, '').replace(/\s/g, ''), 'base64');
    if (data.subarray(0, 6).toString() !== 'SSHSIG' || data.readUInt32BE(6) !== 1) return null;
    const size = data.readUInt32BE(10);
    if (size < 1 || size > data.length - 14) return null;
    return `SHA256:${createHash('sha256').update(data.subarray(14, 14 + size)).digest('base64').replace(/=+$/, '')}`;
  } catch { return null; }
}
export async function verifyApproval(op, fingerprints, { runner = opsProcess, tmpRoot = undefined } = {}) {
  const signature = op.approval?.signature;
  if (typeof signature !== 'string' || signature.length > 16_384) return false;
  const fp = signatureFingerprint(signature);
  if (!fp || !fingerprints.includes(fp)) return false;
  return withPrivateTmpDir(async (dir) => {
    const sig = writePrivateFile(path.join(dir, 'approval.sig'), signature);
    const res = await runner('ssh-keygen', ['-Y', 'check-novalidate', '-n', 'cretli-ops-approval', '-s', sig], { input: approvalPayload(op) });
    return res.code === 0;
  }, { tmpRoot });
}
export function createOpsKeyService({ projectStore, dataDir, homeDir = os.homedir(), runner = opsProcess, now = () => new Date(), checkVersion = requireModernSsh, tmpRoot = undefined }) {
  const store = createSshKeyStore({ dataDir });
  function current() { return store.list().find((key) => key.role === 'ops' && key.location?.instance === projectStore.ensureInstanceId() && !key.retiredAt) || null; }
  const identityFile = () => { const key = current(); if (!key) throw new ProjectStoreError('ops-key-missing', 409); return key.location.path; };
  async function assertEncrypted() {
    const result = await runner('ssh-keygen', ['-y', '-P', '', '-f', identityFile()], { input: '' });
    if (result.code === 0) throw new ProjectStoreError('ops-key-not-encrypted', 409);
  }
  async function generate(passphrase, rotate = false) {
    validatePassphrase(passphrase); await checkVersion();
    const old = current();
    if (old && !rotate) throw new ProjectStoreError('ops-key-exists', 409);
    const instance = projectStore.ensureInstanceId();
    const name = `cretli-ops-${instance}${rotate ? `-${now().getTime()}` : ''}`;
    const file = path.join(homeDir, '.ssh', name);
    if (fs.existsSync(file) || fs.existsSync(`${file}.pub`)) throw new ProjectStoreError('ops-key-exists', 409);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const res = await runner('ssh-keygen', ['-q', '-t', 'ed25519', '-C', name, '-f', file], { input: `${passphrase}\n${passphrase}\n` });
    if (res.code !== 0) throw new ProjectStoreError('ops-key-passphrase', 400);
    fs.chmodSync(file, 0o600);
    const pub = parsePublicKeyLine(fs.readFileSync(`${file}.pub`, 'utf8'));
    if (!pub) throw new ProjectStoreError('ops-key-invalid', 502);
    const at = now().toISOString();
    const record = { fingerprint: fingerprintOfBlob(pub.blob), type: 'ED25519', comment: name, publicKey: pub.publicKey,
      role: 'ops', location: { kind: 'file', path: file, instance }, firstSeen: at, lastSeen: at,
      retiredFingerprints: [...(old?.retiredFingerprints || []), ...(old ? [{ fingerprint: old.fingerprint, retiredAt: at }] : [])] };
    store.putManaged(record, old?.fingerprint, at);
    return record;
  }
  return { current, identityFile, generate, assertEncrypted,
    async sign(op, passphrase) {
      validatePassphrase(passphrase); await checkVersion(); await assertEncrypted();
      return withPrivateTmpDir(async (dir) => {
        const file = writePrivateFile(path.join(dir, 'approval'), approvalPayload(op));
        const res = await runner('ssh-keygen', ['-Y', 'sign', '-f', identityFile(), '-n', 'cretli-ops-approval', file], { input: `${passphrase}\n` });
        if (res.code !== 0) throw new ProjectStoreError('ops-key-passphrase', 400);
        const signature = fs.readFileSync(`${file}.sig`, 'utf8');
        if (!(await verifyApproval({ ...op, approval: { signature } }, [current().fingerprint], { runner, tmpRoot }))) throw new ProjectStoreError('ops-approval-invalid', 409);
        return { signature, signedAt: now().toISOString() };
      }, { tmpRoot });
    },
  };
}
