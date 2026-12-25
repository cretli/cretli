import { parentPort, workerData } from 'node:worker_threads';
import { backup, DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';

try {
  const db = new DatabaseSync(workerData.source, { readOnly: true });
  // One step for the whole file. SQLite restarts a stepped backup from page zero each time another connection
  // writes, so on a busy server the default 100-page steps rewrote a large database many times over. In WAL mode
  // the single read transaction does not block writers, and this runs off the main thread.
  try { await backup(db, workerData.destination, { rate: -1 }); } finally { db.close(); }
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(workerData.destination)) hash.update(chunk);
  parentPort.postMessage({ ok: true, size: fs.statSync(workerData.destination).size, sha256: hash.digest('hex') });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.message || error) });
}
