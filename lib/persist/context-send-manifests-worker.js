/** Prune and atomically rewrite oversized context send snapshots outside the server event loop. */
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { writeJsonAtomic } from './atomic-write.js';
import { applyOp, BACKUP_BEFORE_PRUNE_BYTES, pruneOrphanPreviews, pruneStore } from './context-send-manifests-persist.js';

try {
  const { file, journal, nowMs } = workerData;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const store = {
    chats: data && typeof data.chats === 'object' && data.chats ? data.chats : {},
    previews: data && typeof data.previews === 'object' && data.previews ? data.previews : {},
  };
  try {
    for (const line of fs.readFileSync(journal, 'utf8').split('\n')) {
      if (!line) continue;
      try { applyOp(store, JSON.parse(line)); } catch { /* Ignore a torn journal tail. */ }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const originalChats = { ...store.chats };
  const originalPreviews = { ...store.previews };
  const rowsShrunk = pruneStore(store, nowMs);
  const previewsShrunk = pruneOrphanPreviews(store, nowMs);
  const needsBackup = (rowsShrunk || previewsShrunk) && fs.statSync(file).size >= BACKUP_BEFORE_PRUNE_BYTES;
  const delta = { removed: {}, slimmed: {}, previewsRemoved: {} };
  for (const [chatId, before] of Object.entries(originalChats)) {
    const after = new Map((store.chats[chatId] || []).map((row) => [row?.sendId, row]));
    for (const row of before) {
      if (!after.has(row?.sendId)) (delta.removed[chatId] ||= []).push(row?.sendId);
      else if (!row.compacted && after.get(row?.sendId)?.compacted) (delta.slimmed[chatId] ||= []).push(row?.sendId);
    }
  }
  for (const [chatId, preview] of Object.entries(originalPreviews)) {
    if (!(chatId in store.previews)) delta.previewsRemoved[chatId] = preview;
  }
  parentPort.postMessage({ type: 'prepared' });
  parentPort.once('message', (message) => {
    if (message?.type !== 'commit') return;
    try {
      if (needsBackup) {
        const backup = `${file}.pre-prune.bak`;
        if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
      }
      writeJsonAtomic(file, { v: 1, ...store }, 'utf8', { compact: true });
      parentPort.postMessage({ type: 'committed', delta });
    } catch (error) {
      parentPort.postMessage({ error: String(error?.message || error) });
    }
  });
} catch (error) {
  parentPort.postMessage({ error: String(error?.message || error) });
}
