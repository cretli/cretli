/**
 * The audit key: the unencrypted key restricted to read-only server access.
 * The separate operations key is encrypted (see ops-key.js).
 *
 * `ssh-keygen -t ed25519 -N '' -f ~/.ssh/cretli-audit-<instanceId>[-<n>]`
 * creates the pair (argv, no shell). The private half is never opened by
 * Cretli: only its existence and mode are checked (`lstat`/`chmod`), OpenSSH
 * reads it when the collector connects. The public half (`.pub`) is read to
 * learn the fingerprint and to render the installer.
 *
 * The key has no passphrase, so any process running as this user (agents
 * included) can use it; the servers limit it (`restrict`, `from=`, forced
 * `cretli-agent`). Rotation creates the next generation and keeps the old pair
 * on disk until a human confirms the new key is installed everywhere.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectStoreError } from '../projects/validate.js';
import { assertSafeSshValue } from '../projects/ssh-tmp-config.js';
import { defaultSshRunner, fingerprintOfBlob, parsePublicKeyLine } from '../projects/ssh-keys.js';
import { createServerAuditStore } from './audit-key-store.js';

const INSTANCE_ID_RE = /^[a-f0-9]{16}$/;
const MAX_GENERATION = 999;

/**
 * Base name of one generation.
 * @param {string} instanceId
 * @param {number} generation
 */
export function auditKeyName(instanceId, generation) {
  if (!INSTANCE_ID_RE.test(String(instanceId || ''))) throw new ProjectStoreError('serverAuditStorageUnavailable', 503);
  return generation <= 1 ? `cretli-audit-${instanceId}` : `cretli-audit-${instanceId}-${generation}`;
}

/** @param {string} file */
function exists(file) {
  try { fs.lstatSync(file); return true; } catch { return false; }
}

/**
 * @param {{
 *   projectStore: { ensureInstanceId: () => string },
 *   auditStore?: ReturnType<typeof createServerAuditStore>,
 *   homeDir?: string, dataDir?: string,
 *   runner?: import('../projects/ssh-keys.js').SshRunner, now?: () => Date,
 * }} opts
 */
export function createAuditKeyService({ projectStore, auditStore, homeDir, dataDir, runner = defaultSshRunner, now = () => new Date() }) {
  const store = auditStore || createServerAuditStore({ dataDir });
  const sshDir = path.join(homeDir || os.homedir(), '.ssh');

  /** @param {string} name */
  function privatePath(name) { return path.join(sshDir, name); }

  /** Lowest generation above `min` whose files do not exist yet. */
  function freeGeneration(instanceId, min) {
    for (let generation = Math.max(1, min); generation <= MAX_GENERATION; generation += 1) {
      const file = privatePath(auditKeyName(instanceId, generation));
      if (!exists(file) && !exists(`${file}.pub`)) return generation;
    }
    throw new ProjectStoreError('auditKeyUnavailable', 409);
  }

  /**
   * Generate one pair with ssh-keygen and describe it from the `.pub` file.
   * @param {string} instanceId
   * @param {number} generation
   */
  async function generate(instanceId, generation) {
    const name = auditKeyName(instanceId, generation);
    const file = assertSafeSshValue(privatePath(name), 'auditKey.path');
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const res = await runner('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', file]);
    if (res.code !== 0 || !exists(file)) throw new ProjectStoreError('auditKeyGenerateFailed', 502);
    // ssh-keygen already writes 0o600; enforce it without opening the file.
    fs.chmodSync(file, 0o600);
    let pubText = '';
    try { pubText = fs.readFileSync(`${file}.pub`, 'utf8'); } catch { /* Reported below. */ }
    const pub = parsePublicKeyLine(pubText.split(/\r?\n/)[0]);
    if (!pub || pub.keyType !== 'ssh-ed25519') throw new ProjectStoreError('auditKeyGenerateFailed', 502);
    return { name, generation, fingerprint: fingerprintOfBlob(pub.blob), publicKey: pub.publicKey, createdAt: now().toISOString() };
  }

  /** @param {import('./audit-key-store.js').AuditKeyRecord | null} record */
  function describe(record) {
    if (!record) return null;
    const file = privatePath(record.name);
    return { ...record, path: file, present: exists(file) && exists(`${file}.pub`) };
  }

  const api = {
    sshDir,
    /** Public view: current key and retired pairs still on disk. */
    status() {
      const doc = store.read();
      return { current: describe(doc.key.current), previous: doc.key.previous.map((k) => describe(k)) };
    },
    /** Current key record (public data) or null. */
    current() {
      return store.read().key.current;
    },
    /**
     * Identity file of the current key for the collector's temporary config.
     * Throws `auditKeyMissing` (409) before the key exists.
     */
    identityFile() {
      const current = store.read().key.current;
      if (!current) throw new ProjectStoreError('auditKeyMissing', 409);
      return assertSafeSshValue(privatePath(current.name), 'auditKey.path');
    },
    /** Fingerprints of every audit key Cretli keeps (inventory `role: audit`). */
    fingerprints() {
      const { key } = store.read();
      return [key.current, ...key.previous].filter(Boolean).map((k) => /** @type {any} */ (k).fingerprint);
    },
    /** Create the first pair when none exists; idempotent afterwards. */
    async ensure() {
      const existing = store.read().key.current;
      if (existing) return describe(existing);
      const instanceId = projectStore.ensureInstanceId();
      const record = await generate(instanceId, freeGeneration(instanceId, 1));
      store.update((doc) => { if (!doc.key.current) doc.key.current = record; });
      return describe(store.read().key.current);
    },
    /**
     * Create the next generation and make it current. The old pair stays on
     * disk (listed in `previous`) until `retire()` is confirmed by a human.
     */
    async rotate() {
      const doc = store.read();
      const old = doc.key.current;
      if (!old) throw new ProjectStoreError('auditKeyMissing', 409);
      const instanceId = projectStore.ensureInstanceId();
      const highest = Math.max(old.generation || 1, ...doc.key.previous.map((k) => k.generation || 1));
      const record = await generate(instanceId, freeGeneration(instanceId, highest + 1));
      store.update((next) => {
        if (next.key.current) next.key.previous.push({ ...next.key.current, retiredAt: now().toISOString() });
        next.key.current = record;
      });
      return api.status();
    },
    /**
     * Delete a retired pair from disk. Requires the human's confirmation that
     * the new key is installed on every server; the current key is refused.
     * @param {{ fingerprint?: unknown, confirmInstalled?: unknown }} input
     */
    retire(input) {
      if (input?.confirmInstalled !== true) throw new ProjectStoreError('auditKeyConfirmRequired', 400, 'confirmInstalled');
      const fingerprint = String(input?.fingerprint || '');
      const doc = store.read();
      if (doc.key.current?.fingerprint === fingerprint) throw new ProjectStoreError('auditKeyIsCurrent', 409, 'fingerprint');
      const record = doc.key.previous.find((k) => k.fingerprint === fingerprint);
      if (!record) throw new ProjectStoreError('auditKeyUnknown', 404, 'fingerprint');
      const file = privatePath(record.name);
      // unlink removes the directory entry; the key file itself is never opened.
      for (const target of [file, `${file}.pub`]) {
        try { fs.unlinkSync(target); } catch (err) {
          if (/** @type {any} */ (err)?.code !== 'ENOENT') throw new ProjectStoreError('auditKeyUnavailable', 409);
        }
      }
      store.update((next) => { next.key.previous = next.key.previous.filter((k) => k.fingerprint !== fingerprint); });
      return api.status();
    },
  };
  return api;
}
