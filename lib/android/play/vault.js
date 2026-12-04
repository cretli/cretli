import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
export const digest = (value) => createHash('sha256').update(value).digest('hex');

/** Dedicated encrypted store; neither master key nor ciphertext belongs in the repository/data backup. */
export class PlayVault {
  constructor({ directory = process.env.CRETLI_PLAY_SECRETS_DIR, keyFile = process.env.CRETLI_PLAY_MASTER_KEY_FILE } = {}) {
    this.directory = directory; this.keyFile = keyFile;
  }
  key() {
    if (!this.directory || !this.keyFile || !path.isAbsolute(this.directory) || !path.isAbsolute(this.keyFile)) throw fail('needs-secret-store-configuration');
    for (const p of [this.directory, this.keyFile]) {
      const real = fs.realpathSync(p);
      const repo = fs.realpathSync(process.cwd());
      if (real === repo || real.startsWith(repo + path.sep) || real.split(path.sep).includes('data')) throw fail('secret-store-must-be-outside-repository');
      for (let parent = real; ; parent = path.dirname(parent)) {
        if (fs.existsSync(path.join(parent, '.git'))) throw fail('secret-store-must-be-outside-repository');
        if (parent === path.dirname(parent)) break;
      }
      const stat = fs.lstatSync(p);
      if (stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw fail('unsafe-secret-store-permissions');
    }
    if (path.resolve(this.keyFile).startsWith(path.resolve(this.directory) + path.sep)) throw fail('master-key-must-be-separate');
    const key = fs.readFileSync(this.keyFile);
    if (key.length !== 32) throw fail('master-key-must-be-32-bytes');
    return key;
  }
  file(scope) { return path.join(this.directory, digest(scope) + '.enc'); }
  read(scope) {
    const key = this.key();
    try {
      const file = this.file(scope), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (stat.mode & 0o077)) throw fail('unsafe-secret-file-permissions');
      const bytes = fs.readFileSync(file);
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(scope)); decipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
    } catch (e) { if (e.code === 'ENOENT') return {}; throw fail('secret-store-unavailable', 503); }
  }
  write(scope, value) {
    const key = this.key(), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(scope));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    const target = this.file(scope), temp = target + '.' + randomBytes(8).toString('hex');
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), encrypted])); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(temp, target);
      const directoryFd = fs.openSync(this.directory, 'r');
      try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
}
