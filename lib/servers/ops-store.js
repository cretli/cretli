import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';

// A synchronous read/change/rename prevents interleaving updates in this process.
export function createOpsStore({ dataDir = resolveDataPath(), now = () => new Date() } = {}) {
  const file = path.join(dataDir, 'server-operations.json');
  function read() {
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(doc.operations)) throw Error('Invalid operations store');
      return doc.operations;
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  function update(change) {
    const rows = read(); const result = change(rows);
    const retained = rows.filter((row) => Date.parse(row.createdAt) >= now().getTime() - 90 * 86400_000);
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(tmp, JSON.stringify({ version: 1, operations: retained }), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file); }
    finally { fs.rmSync(tmp, { force: true }); }
    return result;
  }
  return { file, list: read, get: (id) => read().find((row) => row.id === id), update };
}
