import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

// Keep capabilities out of command lines, chat history, config and backups.
// Only inspect our own ring. The kernel expires entries even if Cretli never returns.
export function adminRecovery(dataDir) {
  if (!dataDir || process.platform !== 'linux') return null;
  const name = 'cretli-admin-' + createHash('sha256').update(resolve(dataDir)).digest('hex');
  function run(args, input) {
    return execFileSync('/usr/bin/keyctl', args, {
      input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 1000, maxBuffer: 1048576,
    }).trim();
  }
  function ring(create) {
    try { return run(['search', '@s', 'keyring', name]); }
    catch {
      if (!create) return null;
      return run(['newring', name, '@s']);
    }
  }
  return {
    load() {
      const parent = ring(false);
      if (!parent) return [];
      const rows = [];
      for (const key of run(['rlist', parent]).split(/\s+/).filter(Boolean)) {
        try {
          const row = JSON.parse(run(['pipe', key]));
          if (row?.until > Date.now() && typeof row.id === 'string' &&
              run(['search', parent, 'big_key', row.id]) === key) rows.push(row);
        } catch { /* An individual key can expire during enumeration. */ }
      }
      return rows;
    },
    save(row) {
      const parent = ring(true);
      run(['timeout', parent, '1800']);
      const key = run(['padd', 'big_key', row.id, parent], JSON.stringify(row));
      try {
        run(['timeout', key, String(Math.max(1, Math.ceil((row.until - Date.now()) / 1000)))]);
      } catch (error) {
        run(['unlink', key, parent]);
        throw error;
      }
    },
  };
}
