/**
 * Seeding of widget instances into the real widget store file for e2e specs (instances of server-only
 * types need a live agent run, so the specs write them directly; the store re-reads its file on
 * every call).
 *
 * Every change is a locked read-modify-write: an exclusive lock file serializes the writers of all
 * workers and specs, the rows are re-read INSIDE the lock, and the new content is written to a
 * uniquely named temp file and renamed into place, so concurrent tests never overwrite each
 * other's rows and a crashed writer never leaves a half-written store.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const E2E_DATA_DIR = process.env.CHAT_E2E_DATA_DIR || path.resolve('.tmp/e2e-data');
export const WIDGET_STORE_FILE = path.join(E2E_DATA_DIR, 'chat-widgets.json');
const LOCK_FILE = `${WIDGET_STORE_FILE}.e2e.lock`;
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 10_000;

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
async function withStoreLock(fn) {
  await fs.mkdir(path.dirname(WIDGET_STORE_FILE), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await fs.open(LOCK_FILE, 'wx', 0o600);
      await handle.close();
      break;
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error;
      // A lock left by a crashed writer is taken over once it is stale.
      try {
        const stat = await fs.stat(LOCK_FILE);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) { await fs.rm(LOCK_FILE, { force: true }); continue; }
      } catch { /* The holder released it meanwhile. */ }
      if (Date.now() > deadline) throw new Error(`widget store lock not acquired: ${LOCK_FILE}`);
      await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(LOCK_FILE, { force: true });
  }
}

/** @returns {Promise<any[]>} */
export async function readWidgetRows() {
  try { return JSON.parse(await fs.readFile(WIDGET_STORE_FILE, 'utf8')).items || []; } catch { return []; }
}

/**
 * Atomically replaces the rows with `mutate(currentRows)`.
 * @param {(rows: any[]) => any[]} mutate
 */
export async function updateWidgetRows(mutate) {
  await withStoreLock(async () => {
    const items = mutate(await readWidgetRows());
    const temp = `${WIDGET_STORE_FILE}.e2e-${process.pid}-${randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ version: 1, items }), { mode: 0o600 });
    await fs.rename(temp, WIDGET_STORE_FILE);
  });
}

/** Adds rows (replacing rows with the same id). @param {Array<Record<string, any>>} rows */
export const addWidgetRows = (rows) => updateWidgetRows((current) => [...current.filter((row) => !rows.some((added) => added.id === row.id)), ...rows]);

/** @param {string[]} ids */
export const removeWidgetRows = (ids) => updateWidgetRows((current) => current.filter((row) => !ids.includes(row.id)));
