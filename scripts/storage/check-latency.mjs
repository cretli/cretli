#!/usr/bin/env node
// Standalone proxy measurement on a closed copy. Does not start the Cretli server.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { DEFERRED_CHECK_QUIET_MS, LARGE_STORAGE_DB_BYTES, scheduleDeferredIntegrityCheck } from '../../lib/storage/db-lifecycle.js';

if (!isMainThread) {
  const uri = pathToFileURL(fs.realpathSync(workerData.file));
  uri.search = '?mode=ro&immutable=1';
  const db = new DatabaseSync(uri, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-8192');
  if (workerData.role === 'storage') {
    const query = db.prepare('SELECT count(*) AS n FROM schema_version');
    parentPort.on('message', () => {
      query.get();
      parentPort.postMessage({ ok: true });
    });
    parentPort.postMessage({ ready: true });
  } else {
    parentPort.once('message', () => {
      const started = performance.now();
      const rows = db.prepare(`PRAGMA ${workerData.mode}`).all();
      db.close();
      parentPort.postMessage({ durationMs: performance.now() - started, ok: rows.length === 1 && rows[0][workerData.mode] === 'ok' });
      parentPort.close();
    });
    parentPort.postMessage({ ready: true });
  }
} else {
  const file = path.resolve(process.argv[2] || '');
  const label = process.argv[3];
  if (!['before', 'after'].includes(label)) throw new Error('Usage: node scripts/storage/check-latency.mjs CLOSED_COPY.sqlite before|after');
  const mode = label === 'after' && fs.statSync(file).size >= LARGE_STORAGE_DB_BYTES ? 'quick_check' : 'integrity_check';
  const storage = new Worker(new URL(import.meta.url), { workerData: { file, role: 'storage' } });
  const checker = new Worker(new URL(import.meta.url), { workerData: { file, role: 'checker', mode } });
  const ready = (worker) => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  const started = performance.now();
  let server;
  let cancelGate = () => {};
  try {
    await Promise.all([ready(storage), ready(checker)]);
    // Include a tiny storage request in the synthetic health endpoint to expose queue contention.
    server = http.createServer((req, res) => {
      storage.once('message', () => { res.writeHead(200); res.end('ok'); });
      storage.postMessage('probe');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const url = `http://127.0.0.1:${server.address().port}/api/health`;
    const samples = [];
    let completed = false;
    const completion = new Promise((resolve, reject) => { checker.once('message', (r) => { completed = true; resolve(r); }); checker.once('error', reject); });
    const gateStarted = performance.now();
    if (label === 'after') {
      // The synthetic server is ready and storage is idle during this gate.
      // Probes start with the scan so they do not prevent the quiet window.
      await new Promise((resolve) => {
        cancelGate = scheduleDeferredIntegrityCheck({
          isReady: () => server.listening,
          isQuiet: () => true,
          quietMs: mode === 'quick_check' ? DEFERRED_CHECK_QUIET_MS : 0,
          start: resolve,
        });
      });
    }
    const gateMs = performance.now() - gateStarted;
    const checkStarted = performance.now();
    checker.postMessage('start');
    let due = checkStarted;
    while (!completed) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, due - performance.now())));
      if (completed) break;
      const sampleStart = performance.now();
      const timerLagMs = Math.max(0, sampleStart - due);
      await new Promise((resolve, reject) => {
        const req = http.get(url, (res) => { res.resume(); res.once('end', resolve); });
        req.setTimeout(30000, () => req.destroy(new Error('health timeout')));
        req.once('error', reject);
      });
      samples.push({ offsetMs: sampleStart - checkStarted, httpMs: performance.now() - sampleStart, timerLagMs });
      due += 1000;
    }
    const result = await completion;
    const stats = (key) => {
      const sorted = samples.map((s) => s[key]).sort((a, b) => a - b);
      return { p99: sorted[Math.max(0, Math.ceil(sorted.length * 0.99) - 1)] ?? null, max: sorted.at(-1) ?? null };
    };
    console.log(JSON.stringify({ label, mode, measurement: 'synthetic HTTP plus schema_version count in a separate worker; immutable closed copy', bytes: fs.statSync(file).size, ...result, readinessQuietGate: label === 'after', gateMs, samples: samples.length, sampleIntervalMs: 1000, httpMs: stats('httpMs'), timerLagMs: stats('timerLagMs'), sampleValues: samples, totalMs: performance.now() - started }));
    if (!result.ok || !samples.length) process.exitCode = 1;
  } finally {
    cancelGate();
    if (server) await new Promise((resolve) => server.close(resolve));
    await Promise.all([storage.terminate(), checker.terminate()]);
  }
}
