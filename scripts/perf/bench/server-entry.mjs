import { startReadMetrics } from '../../../lib/server-health/read-phases.js';
// Benchmark-only entry of the server under test. It boots the real server.js in this process and
// accepts IPC commands from the benchmark parent to drive N synthetic chat streams through the
// production room broadcast (WebSocket fan-out) and history persistence. No model or agent runs:
// the streamed frames are synthetic text deltas.
//
// It refuses to run without the parent's IPC channel and an owned benchmark data directory.
import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CRETLI_PERF_BENCH_ROOT || '';
const token = process.env.CRETLI_PERF_BENCH_TOKEN || '';
const dataDir = process.env.CRETLI_DATA_DIR || '';
let ownerToken = '';
try { ownerToken = fs.readFileSync(path.join(root, '.cretli-perf-bench'), 'utf8').trim(); } catch { /* refused below */ }
if (!process.send || !root || !token || ownerToken !== token || path.resolve(dataDir) !== path.join(root, 'data')) {
  console.error('perf-bench server entry: refusing to start outside an owned benchmark directory');
  process.exit(3);
}

await import('../../../server.js');
const sdkWs = await import('../../../lib/sdk/cursor-agent-sdk-ws.ts');
const { appendChatHistoryEvents } = await import('../../../lib/persist/chat-history-service.js');

const stats = { ticks: 0, frames: 0, roomsMissing: 0, persisted: 0, persistErrors: 0, skippedPersistBatches: 0, lastError: '' };
let timer = null;
let persisting = Promise.resolve();
let persistBusy = false;

/**
 * @param {{ sessions: Array<{ chatId: string, sessionKey: string }>, intervalMs: number, persistEvery: number }} cmd
 */
function startStreams(cmd) {
  stopTimer();
  stats.readPhases = startReadMetrics();
  const chunk = 'Synthetic streamed token block. '.repeat(6);
  timer = setInterval(() => {
    stats.ticks += 1;
    for (const { sessionKey } of cmd.sessions) {
      const room = sdkWs.sdkRoomsForTests.get(sessionKey);
      if (!room) { stats.roomsMissing += 1; continue; }
      sdkWs.broadcastRoom(room, { type: 'sdkEvent', event: { type: 'text-delta', text: chunk } });
      stats.frames += 1;
    }
    // A finished message is persisted every `persistEvery` ticks; batches are serialized so the driver never
    // builds its own unbounded queue in front of the storage worker.
    if (stats.ticks % cmd.persistEvery === 0) {
      if (persistBusy) { stats.skippedPersistBatches += 1; return; }
      persistBusy = true;
      persisting = (async () => {
        for (const { chatId, sessionKey } of cmd.sessions) {
          try {
            await appendChatHistoryEvents(chatId, sessionKey, [{ rec: { kind: 'localUser', text: `Synthetic streamed message ${stats.ticks}. ${chunk}` } }]);
            stats.persisted += 1;
          } catch (error) {
            stats.persistErrors += 1;
            stats.lastError = String(error?.code || error?.message || error).slice(0, 200);
          }
        }
      })().finally(() => { persistBusy = false; });
    }
  }, cmd.intervalMs);
}

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * Full mode: one chat-retention pass and one automatic backup (with SQLite copies) inside the
 * server process, under the same named performance contexts the periodic jobs use, so their loop
 * blocks and storage traffic are attributed exactly like in production.
 */
async function runBackground() {
  const { withPerformanceContext } = await import('../../../lib/server-health/loop-blocks.js');
  const { applyChatRetention } = await import('../../../lib/chat-retention.js');
  const { createAutoBackup } = await import('../../../lib/backup/auto-backup.js');
  const jobs = [
    ['retention', () => applyChatRetention()],
    ['backup', () => createAutoBackup({ dataDir, includeSqlite: true })],
  ];
  const out = [];
  for (const [name, job] of jobs) {
    const t0 = performance.now();
    try {
      const result = await withPerformanceContext(name, job);
      out.push({ name, ok: !(Array.isArray(result?.errors) && result.errors.length), ms: Math.round(performance.now() - t0), errors: Array.isArray(result?.errors) ? result.errors.length : 0 });
    } catch (error) {
      out.push({ name, ok: false, ms: Math.round(performance.now() - t0), error: String(error?.message || error).slice(0, 200) });
    }
  }
  return out;
}

let background = null;

process.on('message', async (/** @type {any} */ message) => {
  const reply = (body) => process.send?.({ id: message?.id, ...body });
  try {
    if (message?.type === 'startStreams') { startStreams(message); reply({ ok: true }); return; }
    if (message?.type === 'startBackground') { background = runBackground(); reply({ ok: true }); return; }
    if (message?.type === 'awaitBackground') { reply({ ok: true, background: background ? await background : [] }); return; }
    if (message?.type === 'roomCount') {
      const keys = Array.isArray(message.sessionKeys) ? message.sessionKeys : [];
      reply({ ok: true, rooms: keys.filter((key) => sdkWs.sdkRoomsForTests.has(key)).length });
      return;
    }
    if (message?.type === 'stopStreams') { stopTimer(); await persisting; reply({ ok: true, stats: { ...stats } }); return; }
    reply({ ok: false, error: `unknown command ${message?.type}` });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  }
});
// The benchmark parent is gone (crash, kill): shut the server down through its own SIGTERM path
// instead of leaving an orphan bound to the temp directory.
process.on('disconnect', () => {
  stopTimer();
  process.kill(process.pid, 'SIGTERM');
});
