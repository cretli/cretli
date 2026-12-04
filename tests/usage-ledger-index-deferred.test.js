/**
 * Deferred `ledger-index.json` writes: hot-path commits do not rewrite the
 * 20 MB+ index per event; a bounded flush (or exit / explicit flush) writes it,
 * and a crash inside the window is recovered from the fsync'ed journal.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LEDGER_INDEX_FLUSH_DELAY_MS,
  commitRunStart,
  commitUsageEvent,
  flushUsageLedgerIndex,
  getUsageLedgerIndexFlushStatus,
  readUsageLedgerState,
  resetUsageLedgerCache,
  resolveUsageDataDir,
} from '../lib/persist/usage-persist.js';
import { createUsageEvent } from '../lib/usage/usage-event.js';
import { makeTempDir } from './helpers/temp-dir.js';

const DAY = '2026-11-20';
const here = path.dirname(fileURLToPath(import.meta.url));
const persistUrl = pathToFileURL(path.join(here, '..', 'lib', 'persist', 'usage-persist.js')).href;
const eventUrl = pathToFileURL(path.join(here, '..', 'lib', 'usage', 'usage-event.js')).href;

/** @param {string} dataDir */
function indexFile(dataDir) {
  return path.join(resolveUsageDataDir(dataDir), 'ledger-index.json');
}

/** @param {Record<string, any>} fields */
function event(fields) {
  return createUsageEvent({ provider: 'other', sourceSessionId: `sess-${fields.runId}`, ...fields });
}

test('default flush window is bounded and enabled', () => {
  assert.ok(LEDGER_INDEX_FLUSH_DELAY_MS > 0 && LEDGER_INDEX_FLUSH_DELAY_MS <= 10 * 60_000);
});

test('commits defer the index write; flush writes one image with every commit', () => {
  const dataDir = makeTempDir('cretli-ledger-deferred-');
  commitRunStart({ harness: 'codex', runId: 'run-a', at: `${DAY}T09:00:00.000Z` }, { dataDir });
  for (let i = 0; i < 5; i += 1) {
    const result = commitUsageEvent(
      event({ harness: 'codex', runId: 'run-a', requestId: `req-${i}`, tokens: { textInput: i + 1 }, at: `${DAY}T09:0${i}:30.000Z` }),
      { dataDir }
    );
    assert.equal(result.status, 'committed');
  }
  assert.equal(existsSync(indexFile(dataDir)), false, 'no index rewrite per commit');
  assert.ok(getUsageLedgerIndexFlushStatus().pending >= 1);
  // Reads in the window use the in-memory image (no rebuild from the journal).
  const live = readUsageLedgerState({ dataDir });
  assert.equal(live.keyCount, 5);
  assert.equal(live.lastScan.filesRead, 0);

  assert.equal(flushUsageLedgerIndex(dataDir).written, 1);
  const onDisk = JSON.parse(readFileSync(indexFile(dataDir), 'utf8'));
  assert.equal(Object.keys(onDisk.keys).length, 5);
  assert.ok(Object.keys(onDisk.runs).length >= 1);
  // Nothing dirty: a second flush writes nothing.
  assert.equal(flushUsageLedgerIndex(dataDir).written, 0);

  // Restart: the persisted index is current, so nothing is rescanned.
  resetUsageLedgerCache(dataDir);
  const reloaded = readUsageLedgerState({ dataDir });
  assert.equal(reloaded.keyCount, 5);
  assert.equal(reloaded.lastScan.filesRead, 0);
});

test('a duplicate commit keeps its diagnostic through the deferred flush', () => {
  const dataDir = makeTempDir('cretli-ledger-deferred-dup-');
  const once = event({ harness: 'claude', runId: 'run-d', requestId: 'req-d', tokens: { textInput: 3 }, at: `${DAY}T10:00:00.000Z` });
  assert.equal(commitUsageEvent(once, { dataDir }).status, 'committed');
  assert.equal(commitUsageEvent(once, { dataDir }).status, 'duplicate');
  resetUsageLedgerCache(dataDir);
  assert.equal(readUsageLedgerState({ dataDir }).diagnostics.duplicates, 1);
});

test('an index file rewritten by another process is not overwritten by a stale image', () => {
  const dataDir = makeTempDir('cretli-ledger-deferred-foreign-');
  commitUsageEvent(event({ harness: 'codex', runId: 'run-f', requestId: 'r1', tokens: { textInput: 1 }, at: `${DAY}T11:00:00.000Z` }), { dataDir });
  flushUsageLedgerIndex(dataDir);
  commitUsageEvent(event({ harness: 'codex', runId: 'run-f', requestId: 'r2', tokens: { textInput: 2 }, at: `${DAY}T11:01:00.000Z` }), { dataDir });
  // Another process commits and writes the index synchronously meanwhile.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { commitUsageEvent } = await import(${JSON.stringify(persistUrl)});
    const { createUsageEvent } = await import(${JSON.stringify(eventUrl)});
    commitUsageEvent(createUsageEvent({ provider: 'other', sourceSessionId: 'sess-run-f', harness: 'codex', runId: 'run-f', requestId: 'r3',
      tokens: { textInput: 3 }, at: '${DAY}T11:02:00.000Z' }), { dataDir: ${JSON.stringify(dataDir)} });
  `], { env: { ...process.env, CRETLI_USAGE_INDEX_FLUSH_MS: '0' }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const foreign = statSync(indexFile(dataDir));
  assert.equal(flushUsageLedgerIndex(dataDir).written, 0, 'stale image dropped');
  assert.equal(statSync(indexFile(dataDir)).mtimeMs, foreign.mtimeMs);
  // Every committed record is still visible (foreign index + journal tail).
  assert.equal(readUsageLedgerState({ dataDir }).keyCount, 3);
});

test('a crash inside the flush window is recovered from the journal; a clean exit flushes', () => {
  const crashDir = makeTempDir('cretli-ledger-deferred-crash-');
  const exitDir = makeTempDir('cretli-ledger-deferred-exit-');
  const script = (dataDir, crash) => `
    const { commitUsageEvent } = await import(${JSON.stringify(persistUrl)});
    const { createUsageEvent } = await import(${JSON.stringify(eventUrl)});
    for (let i = 0; i < 3; i += 1) {
      commitUsageEvent(createUsageEvent({ provider: 'other', sourceSessionId: 'sess-run-c', harness: 'codex', runId: 'run-c', requestId: 'c' + i,
        tokens: { textInput: 1 }, at: '${DAY}T12:0' + i + ':00.000Z' }), { dataDir: ${JSON.stringify(dataDir)} });
    }
    ${crash ? "process.kill(process.pid, 'SIGKILL');" : ''}
  `;
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', script(crashDir, true)], { encoding: 'utf8' });
  assert.equal(crashed.signal, 'SIGKILL');
  assert.equal(existsSync(indexFile(crashDir)), false, 'the crash lost the deferred index image');
  const recovered = readUsageLedgerState({ dataDir: crashDir });
  assert.equal(recovered.keyCount, 3, 'every committed event is recovered from the journal');
  assert.equal(
    commitUsageEvent(event({ harness: 'codex', runId: 'run-c', requestId: 'c0', tokens: { textInput: 1 }, at: `${DAY}T12:00:00.000Z` }), { dataDir: crashDir }).status,
    'duplicate'
  );

  const exited = spawnSync(process.execPath, ['--input-type=module', '-e', script(exitDir, false)], { encoding: 'utf8' });
  assert.equal(exited.status, 0, exited.stderr);
  const onDisk = JSON.parse(readFileSync(indexFile(exitDir), 'utf8'));
  assert.equal(Object.keys(onDisk.keys).length, 3, 'exit hook flushed the deferred index');
});
