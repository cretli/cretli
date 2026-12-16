import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { openStorageDb, scheduleDeferredIntegrityCheck } from '../lib/storage/db-lifecycle.js';
import { createStorageWorkerHost } from '../lib/storage/worker-host.js';
import { markServerReady, resetServerLifecycleForTests } from '../lib/server-lifecycle.js';

const handlersPath = fileURLToPath(new URL('./fixtures/storage-worker-handlers.js', import.meta.url));
const resources = [];
afterEach(async () => {
  for (const cleanup of resources.splice(0).reverse()) await cleanup();
  resetServerLifecycleForTests();
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await sleep(20);
  assert.ok(predicate(), 'condition did not become true');
}
function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-deferred-'));
  resources.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  openStorageDb({ dir }).close();
  openStorageDb({ dir, fullCheck: true }).close();
  const file = path.join(dir, 'cretli-store.sqlite');
  fs.rmSync(`${file}.clean`);
  return { dir, file, stamp: fs.readFileSync(`${file}.full-check`, 'utf8') };
}
async function worker(dir, fault, extra = {}) {
  const w = new Worker(new URL('../lib/storage/sqlite-worker.js', import.meta.url), {
    workerData: { dir, handlersPath, faultInjection: true, largeDbBytes: 1, deferredQuietMs: 300, deferredCheckFault: fault, ...extra },
    stdout: true, stderr: true,
  });
  resources.push(() => w.terminate());
  let output = '';
  w.stdout.on('data', (b) => { output += b; });
  w.stderr.on('data', (b) => { output += b; });
  const ready = await new Promise((resolve, reject) => { w.once('message', resolve); w.once('error', reject); });
  assert.equal(ready.type, 'ready');
  assert.equal(ready.deferredIntegrity, true);
  return { w, output: () => output };
}

test('large store quick_check waits for server readiness and quiet, leaving the full-check stamp unchanged', async () => {
  const { dir, file, stamp } = store();
  const { w, output } = await worker(dir);
  await sleep(800);
  assert.doesNotMatch(output(), /Deferred quick_check started/);
  assert.equal(fs.existsSync(`${file}.quick-check`), false);
  w.postMessage({ type: 'server_ready' });
  const busy = setInterval(() => w.postMessage({ type: 'request', id: 'probe', kind: 'control', name: 'ping' }), 100);
  await sleep(800);
  clearInterval(busy);
  assert.doesNotMatch(output(), /Deferred quick_check started/);
  await until(() => fs.existsSync(`${file}.quick-check`));
  assert.match(output(), /Deferred quick_check started/);
  assert.equal(fs.readFileSync(`${file}.full-check`, 'utf8'), stamp);
  assert.equal(JSON.parse(fs.readFileSync(`${file}.quick-check`, 'utf8')).fullCheckRequired, true);
});

test('large store corruption still logs the failure, persists the marker and refuses the next open', async () => {
  const { dir, file } = store();
  const { w, output } = await worker(dir, 'corrupt');
  w.postMessage({ type: 'server_ready' });
  await until(() => output().includes('the next startup will refuse the store as corrupt'));
  assert.ok(fs.existsSync(`${file}.check-failed`));
  assert.throws(() => openStorageDb({ dir }), (err) => err.code === 'corrupt');
});

test('non-corruption failure retains the full stamp and reports the existing unchanged-stamp message', async () => {
  const { dir, file, stamp } = store();
  const { w, output } = await worker(dir, 'ioerr');
  w.postMessage({ type: 'server_ready' });
  await until(() => output().includes('the check stamp remains unchanged'));
  assert.equal(fs.existsSync(`${file}.check-failed`), false);
  assert.equal(fs.existsSync(`${file}.quick-check`), false);
  assert.equal(fs.readFileSync(`${file}.full-check`, 'utf8'), stamp);
});

test('large store with an old full stamp defers scanning but explicit fullCheck still runs', () => {
  const { dir, file } = store();
  fs.writeFileSync(`${file}.full-check`, JSON.stringify({ lastFullCheckAt: 1 }));
  const h = openStorageDb({ dir, largeDbBytes: 1 });
  assert.equal(h.deferredIntegrity, true);
  h.close();
  assert.equal(JSON.parse(fs.readFileSync(`${file}.full-check`, 'utf8')).lastFullCheckAt, 1);
  const full = openStorageDb({ dir, largeDbBytes: 1, fullCheck: true });
  assert.equal(full.deferredIntegrity, false);
  full.close();
  assert.ok(JSON.parse(fs.readFileSync(`${file}.full-check`, 'utf8')).lastFullCheckAt > 1);
});

test('large store after a clean close trusts a recent quick_check instead of rescanning on every restart', () => {
  const { dir, file } = store();
  fs.writeFileSync(`${file}.full-check`, JSON.stringify({ lastFullCheckAt: 1 }));
  openStorageDb({ dir, largeDbBytes: 1 }).close(); // leaves a clean marker
  const diags = [];
  const openWith = (quickAt) => {
    fs.writeFileSync(`${file}.quick-check`, JSON.stringify({ lastQuickCheckAt: quickAt, fullCheckRequired: true }));
    const h = openStorageDb({ dir, largeDbBytes: 1, onDiag: (d) => diags.push(d) });
    const deferred = h.deferredIntegrity;
    h.close();
    return deferred;
  };
  // Recent quick_check + clean close: no rescan and never a synchronous full scan.
  assert.equal(openWith(Date.now() - 60_000), false);
  assert.equal(diags.at(-1).recentQuickCheck, true);
  assert.equal(diags.at(-1).fullCheckRan, false);
  // Stale or future-dated quick_check stamps do not vouch.
  assert.equal(openWith(Date.now() - 25 * 60 * 60 * 1000), true);
  assert.equal(openWith(Date.now() + 60 * 60 * 1000), true);
  assert.equal(diags.at(-1).fullCheckRan, false);
  // An unclean close always rescans, even with a fresh quick_check.
  fs.writeFileSync(`${file}.quick-check`, JSON.stringify({ lastQuickCheckAt: Date.now() }));
  const crashed = openStorageDb({ dir, largeDbBytes: 1 });
  crashed.close();
  fs.rmSync(`${file}.clean`, { force: true });
  const reopened = openStorageDb({ dir, largeDbBytes: 1, onDiag: (d) => diags.push(d) });
  assert.equal(reopened.deferredIntegrity, true);
  assert.equal(diags.at(-1).recentQuickCheck, false);
  reopened.close();
  // The full-check stamp never moves without a full check.
  assert.equal(JSON.parse(fs.readFileSync(`${file}.full-check`, 'utf8')).lastFullCheckAt, 1);
});

test('host forwards actual server readiness and closing cancels a pending check', async () => {
  resetServerLifecycleForTests();
  const { dir, file, stamp } = store();
  const host = createStorageWorkerHost({ dbDir: dir, handlersPath });
  resources.push(() => host.close({ timeoutMs: 1000 }));
  await host.start();
  await sleep(600);
  assert.equal(fs.readFileSync(`${file}.full-check`, 'utf8'), stamp);
  markServerReady();
  await until(() => fs.readFileSync(`${file}.full-check`, 'utf8') !== stamp);
  await host.close({ timeoutMs: 1000 });
  fs.rmSync(`${file}.clean`, { force: true });
  resetServerLifecycleForTests();
  const second = createStorageWorkerHost({ dbDir: dir, handlersPath });
  resources.push(() => second.close({ timeoutMs: 1000 }));
  await second.start();
  const before = fs.readFileSync(`${file}.full-check`, 'utf8');
  await second.close({ timeoutMs: 1000 });
  markServerReady();
  await sleep(600);
  assert.equal(fs.readFileSync(`${file}.full-check`, 'utf8'), before);
});

test('scheduler: readiness is mandatory, quiet is preferred, max deferral forces the start', async () => {
  let t = 0;
  let ready = false;
  let quiet = false;
  const starts = [];
  const cancel = scheduleDeferredIntegrityCheck({
    isReady: () => ready, isQuiet: () => quiet, start: (info) => starts.push(info),
    quietMs: 100, maxDeferMs: 1000, pollMs: 5, now: () => t,
  });
  resources.push(() => cancel());
  // Never starts before readiness, even long past maxDeferMs and while quiet.
  quiet = true;
  for (let i = 0; i < 5; i += 1) { t += 5000; await sleep(15); }
  assert.deepEqual(starts, []);
  // Ready but busy: waits until the max deferral elapses, then starts forced.
  ready = true;
  quiet = false;
  await sleep(15);
  t += 999;
  await sleep(15);
  assert.deepEqual(starts, []);
  t += 1;
  await until(() => starts.length === 1);
  assert.deepEqual(starts, [{ forced: true }]);
});

test('scheduler: a quiet window after readiness starts unforced exactly once', async () => {
  let t = 0;
  const starts = [];
  const cancel = scheduleDeferredIntegrityCheck({
    isReady: () => true, isQuiet: () => true, start: (info) => starts.push(info),
    quietMs: 100, maxDeferMs: 1_000_000, pollMs: 5, now: () => t,
  });
  resources.push(() => cancel());
  await sleep(15);
  t += 100;
  await until(() => starts.length === 1);
  t += 10_000_000;
  await sleep(30);
  assert.deepEqual(starts, [{ forced: false }]);
});

test('large store under continuous traffic still runs quick_check after max deferral and reports corruption', async () => {
  const { dir, file } = store();
  const { w, output } = await worker(dir, 'corrupt', { deferredQuietMs: 60_000, deferredMaxDeferMs: 600 });
  w.postMessage({ type: 'server_ready' });
  const busy = setInterval(() => w.postMessage({ type: 'request', id: 'probe', kind: 'control', name: 'ping' }), 50);
  resources.push(() => clearInterval(busy));
  await until(() => output().includes('the next startup will refuse the store as corrupt'));
  clearInterval(busy);
  assert.match(output(), /Deferred quick_check started \(quiet window not reached; max deferral elapsed\)/);
  assert.ok(fs.existsSync(`${file}.check-failed`));
});
