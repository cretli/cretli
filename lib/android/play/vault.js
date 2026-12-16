import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
export const digest = (value) => createHash('sha256').update(value).digest('hex');

export function validatePrivatePath(p, { repository = process.cwd(), errors = ['secret-store-must-be-outside-repository', 'unsafe-secret-store-permissions'], directory = false } = {}) {
  if (!p || !path.isAbsolute(p)) throw fail(errors[0]);
  const real = fs.realpathSync(p);
  const repo = fs.realpathSync(repository);
  if (real === repo || real.startsWith(repo + path.sep) || real.split(path.sep).includes('data')) throw fail(errors[0]);
  for (let parent = real; ; parent = path.dirname(parent)) {
    if (fs.existsSync(path.join(parent, '.git'))) throw fail(errors[0]);
    if (parent === path.dirname(parent)) break;
  }
  const stat = fs.lstatSync(p);
  if ((directory && !stat.isDirectory()) || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw fail(errors[1]);
  return real;
}

/**
 * Scopes whose last write, create or remove could not be confirmed durable (`fsync` of the vault
 * directory failed). One map per process, keyed by the normalized vault directory, so every
 * PlayVault/PlayService instance on the same directory sees the same set. It is deliberately
 * memory-only: after a restart the guarantee is narrower (see docs/android-google-play.md).
 * @type {Map<string, Set<string>>}
 */
const unconfirmedByDirectory = new Map();

function normalizedDirectory(directory) {
  const resolved = path.resolve(String(directory || ''));
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

/** Dedicated encrypted store; neither master key nor ciphertext belongs in the repository/data backup. */
export class PlayVault {
  constructor({ directory = process.env.CRETLI_PLAY_SECRETS_DIR, keyFile = process.env.CRETLI_PLAY_MASTER_KEY_FILE, fsImpl = fs } = {}) {
    this.directory = directory; this.keyFile = keyFile; this.fs = fsImpl;
  }
  key() {
    if (!this.directory || !this.keyFile || !path.isAbsolute(this.directory) || !path.isAbsolute(this.keyFile)) throw fail('needs-secret-store-configuration');
    for (const p of [this.directory, this.keyFile]) {
      validatePrivatePath(p, { directory: p === this.directory });
    }
    if (path.resolve(this.keyFile).startsWith(path.resolve(this.directory) + path.sep)) throw fail('master-key-must-be-separate');
    const key = fs.readFileSync(this.keyFile);
    if (key.length !== 32) throw fail('master-key-must-be-32-bytes');
    return key;
  }
  unconfirmedScopes() {
    const key = normalizedDirectory(this.directory);
    let set = unconfirmedByDirectory.get(key);
    if (!set) { set = new Set(); unconfirmedByDirectory.set(key, set); }
    return set;
  }
  /** True while the scope's last change was not confirmed durable in this process. */
  isUnconfirmed(scope) { return this.unconfirmedScopes().has(scope); }
  /** Opens and fsyncs the vault directory; the operation is only reported once this succeeds. */
  syncDirectory() {
    const directoryFd = this.fs.openSync(this.directory, 'r');
    try { this.fs.fsyncSync(directoryFd); } finally { this.fs.closeSync(directoryFd); }
  }
  /** A change reached the directory but could not be made durable: the scope is inactive until a confirmed operation. */
  markUnconfirmed(scope) {
    this.unconfirmedScopes().add(scope);
    return Object.assign(fail('secret-store-write-unconfirmed', 503), { committed: true });
  }
  file(scope) { return path.join(this.directory, digest(scope) + '.enc'); }
  read(scope) {
    const key = this.key();
    let bytes;
    try {
      const file = this.file(scope), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (stat.mode & 0o077)) throw fail('unsafe-secret-file-permissions');
      bytes = this.fs.readFileSync(file);
    } catch (e) { if (e.code === 'ENOENT') return {}; throw fail('secret-store-unavailable', 503); }
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(scope)); decipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
    } catch {
      // Only invalid content read successfully may be repaired; an I/O failure proves nothing about the entry.
      throw Object.assign(fail('secret-store-unavailable', 503), { permanentCorruption: true });
    }
  }
  write(scope, value) {
    const key = this.key(), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(scope));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    const target = this.file(scope), temp = target + '.' + randomBytes(8).toString('hex');
    let renamed = false;
    try {
      const fd = this.fs.openSync(temp, 'wx', 0o600);
      try { this.fs.writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), encrypted])); this.fs.fsyncSync(fd); }
      finally { this.fs.closeSync(fd); }
      this.fs.renameSync(temp, target);
      renamed = true;
      this.syncDirectory();
    } catch (error) { if (renamed) throw this.markUnconfirmed(scope); throw error; }
    finally { if (this.fs.existsSync(temp)) this.fs.unlinkSync(temp); }
    this.unconfirmedScopes().delete(scope);
  }
  /**
   * Deletes the scope's file and ALWAYS fsyncs the directory afterwards, also when the file was
   * already gone (`ENOENT`), so a retried delete after a failed fsync becomes durable. Success is only
   * reported after the fsync; a failed fsync leaves the scope unconfirmed (inactive for the callers
   * that check `isUnconfirmed`) until a confirmed operation on it.
   */
  remove(scope) {
    this.key();
    try { this.fs.unlinkSync(this.file(scope)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    try { this.syncDirectory(); } catch { throw this.markUnconfirmed(scope); }
    this.unconfirmedScopes().delete(scope);
  }
  /**
   * Creates the scope's file atomically only when it does not exist: a temp file in the same directory
   * is hard-linked to the target (`EEXIST` returns false). Filesystems without hard links fail with
   * `vault-link-unsupported` and nothing is stored.
   * @returns {boolean} true when this call created the file
   */
  create(scope, value) {
    const key = this.key(), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(scope));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    const target = this.file(scope), temp = target + '.' + randomBytes(8).toString('hex');
    let linked = false;
    try {
      const fd = this.fs.openSync(temp, 'wx', 0o600);
      try { this.fs.writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), encrypted])); this.fs.fsyncSync(fd); }
      finally { this.fs.closeSync(fd); }
      try { this.fs.linkSync(temp, target); linked = true; }
      catch (error) {
        if (error?.code === 'EEXIST') return false;
        if (['EPERM', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error?.code)) throw fail('vault-link-unsupported', 501);
        throw error;
      }
      try { this.fs.unlinkSync(temp); } catch { /* the temp name is removed in finally */ }
      this.syncDirectory();
    } catch (error) { if (linked) throw this.markUnconfirmed(scope); throw error; }
    finally { try { if (this.fs.existsSync(temp)) this.fs.unlinkSync(temp); } catch { /* best effort */ } }
    this.unconfirmedScopes().delete(scope);
    return true;
  }
  /** Test hook: forgets every unconfirmed scope (simulates a fresh process). */
  static resetUnconfirmed() { unconfirmedByDirectory.clear(); }
}
