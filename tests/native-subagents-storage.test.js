import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootParts, makeRoot, GENERATION } from './fixtures/storage-history-adapter-harness.js';
import { createNativeSubagentService } from '../lib/native-subagents/service.js';
import { createChatHistoryAdapter } from '../lib/persist/chat-history-adapter.js';
import { createSqliteHistoryBackend } from '../lib/persist/chat-history-backend-sqlite.js';
import { createHistoryPendingBuffer } from '../lib/persist/history-pending-buffer.js';
import { applyLegacyImport, planLegacyImport } from '../lib/storage/history-import.js';
import { applyRollbackExport, planRollbackExport } from '../lib/storage/history-rollback.js';
import { createRollbackReadOnlyHistoryBackend } from '../lib/persist/chat-history-backend-rollback.js';
import { normalizeNativeSubagentEvent } from '../lib/native-subagents/contract.js';
import * as legacy from '../lib/persist/chat-history-persist.js';
import { resolveDataPath } from '../lib/runtime-paths.js';
import { bumpChatHistoryRevision, clearChatHistoryRevision } from '../lib/persist/chat-history-revisions.js';

const event = (over = {}) => ({ harness: 'claude', nativeSessionId: 's1', nativeAgentId: 'a1', invocationId: 'r1', type: 'message', role: 'assistant', nativeMessageId: 'm1', text: 'he', ...over });
/** Same revision publishing as lib/persist/chat-history-service.js `onHistoryCommitted`; the native read cache keys on it. */
const publishCommit = (e) => {
  if (e.operation === 'delete') clearChatHistoryRevision(e.chatId);
  else if (e.operation === 'copy' || (e.operation === 'append' && e.appended?.length)) bumpChatHistoryRevision(e.chatId, Number(e.headSeq) || 0);
};
const serviceFor = (adapter, bootId = 'boot-1') => createNativeSubagentService({ persistence: adapter, bootId, getParent: async (id) => ({ id, workspaceId: 'ws-1' }) });

// F1 and F2 use the real coordinator, worker, receipts, pending journal and fragment protocol.
test('R1A1-F1/F2: two independent adapters replay deltas, isolate invocations, and preserve parent history', async (t) => {
  const root = makeRoot('native-storage-');
  const parts = await bootParts({ root, onCommitted: publishCommit });
  t.after(async () => { await parts.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const pending = createHistoryPendingBuffer({ dir: path.join(root, 'pending-other') });
  await pending.open();
  const second = createChatHistoryAdapter({ backend: createSqliteHistoryBackend({ store: parts.baseStore, pendingBuffer: pending, datasetGeneration: GENERATION }), kind: 'sqlite' });
  const firstService = serviceFor(parts.adapter); const secondService = serviceFor(second);
  await parts.adapter.appendChatHistoryEvents('p1', '', [{ rec: { kind: 'localUser', text: 'parent only' } }]);
  const delta = event({ text: 'llo', append: true, eventId: 'delta-1' });
  await firstService.ingest('p1', [event(), delta]);
  await secondService.ingest('p1', [event(), delta]);
  await Promise.all([
    firstService.ingest('p1', [event({ nativeMessageId: 'm2', text: 'second' })]),
    secondService.ingest('p1', [event({ nativeAgentId: 'a2', text: 'parallel' })]),
  ]);
  const agent = (await firstService.list('p1')).subagents.find((a) => a.nativeAgentId === 'a1');
  let page = await secondService.readPage('p1', agent.id);
  assert.deepEqual(page.entries.map((e) => e.text), ['hello', 'second']);
  await firstService.ingest('p1', [event({ type: 'status', status: 'running', invocationSeq: 1 }), event({ text: 'new run', invocationId: 'r2', invocationSeq: 2 }), event({ type: 'status', status: 'running', invocationId: 'r2', invocationSeq: 2 })]);
  await secondService.ingest('p1', [event({ type: 'status', status: 'failed', evidence: 'old', invocationId: 'r-old', invocationSeq: 0 })]);
  page = await firstService.readPage('p1', agent.id);
  assert.deepEqual(page.entries.map((e) => e.text), ['hello', 'second', 'new run']);
  assert.equal((await firstService.get('p1', agent.id)).status, 'running');
  assert.equal((await serviceFor(second, 'boot-2').get('p1', agent.id)).status, 'unknown');
  assert.deepEqual((await parts.adapter.loadChatHistory('p1')).events.map((e) => e.rec.text), ['parent only']);
  assert.equal(parts.pendingBuffer.stats().entries, 0);
  await parts.adapter.deleteChatHistory('p1');
  assert.deepEqual((await firstService.list('p1')).subagents, []);
  await assert.rejects(() => firstService.ingest('p1', [event({ text: 'late' })]), (error) => error.details?.conflictKind === 'history_parent_deleted');
});

test('R1A1-F2: large native tool output uses staged fragments, bounded pages, and restart recovery', async (t) => {
  const root = makeRoot('native-large-');
  let parts = await bootParts({ root });
  t.after(async () => { await parts.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const service = serviceFor(parts.adapter);
  const output = '🧪'.repeat(90_000);
  await service.ingest('p1', [event({ type: 'tool_result', nativeToolId: 't1', output })]);
  const id = (await service.list('p1')).subagents[0].id;
  assert.equal((await service.readPage('p1', id)).entries[0].output, output);
  assert.equal((await parts.baseStore.listStages({ datasetGeneration: GENERATION })).stages.length, 0);
  await parts.close();
  parts = await bootParts({ root });
  assert.equal((await serviceFor(parts.adapter).readPage('p1', id)).entries[0].output, output);
});

test('R1A1-F2: legacy native metadata survives import and verified readonly rollback', async (t) => {
  const root = makeRoot('native-cutover-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  legacy.deleteChatHistory('p1');
  const mutation = { event: normalizeNativeSubagentEvent(event()), workspaceKey: 'ws-1', bootId: 'boot-1', stamp: new Date().toISOString() };
  legacy.mutateNativeSubagents('p1', mutation);
  legacy.appendChatHistoryEvents('p1', '', [{ rec: { kind: 'localUser', text: 'parent' } }]);
  const legacyDir = path.join(root, 'legacy'); fs.mkdirSync(legacyDir);
  fs.copyFileSync(resolveDataPath('chat-history', 'p1.json'), path.join(legacyDir, 'p1.json'));
  const plan = planLegacyImport({ legacyDir, datasetGeneration: GENERATION, minQuietMs: 0 });
  assert.equal(plan.ok, true);
  const dbDir = path.join(root, 'db');
  applyLegacyImport({ legacyDir, stagingOut: path.join(root, 'staging'), datasetGeneration: GENERATION, confirmPlanHash: plan.planHash });
  fs.mkdirSync(dbDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'staging', 'cretli-store.sqlite'), path.join(dbDir, 'cretli-store.sqlite'));
  const parts = await bootParts({ root });
  const service = serviceFor(parts.adapter);
  const id = (await service.list('p1')).subagents[0].id;
  assert.equal((await service.readPage('p1', id)).entries[0].text, 'he');
  await parts.close();
  const exportDir = path.join(root, 'rollback');
  const rollbackPlan = planRollbackExport({ storeDir: dbDir });
  applyRollbackExport({ storeDir: dbDir, legacyOut: exportDir, confirmPlanHash: rollbackPlan.planHash });
  const control = JSON.parse(fs.readFileSync(path.join(exportDir, 'rollback-control', 'control.json'), 'utf8'));
  const backend = createRollbackReadOnlyHistoryBackend({ exportDir, storeDir: dbDir, controlState: { readHwm: () => control.requiredMinimumFenceEpoch, readRestorePause: () => true } });
  const rollback = serviceFor(createChatHistoryAdapter({ backend, kind: 'rollback-readonly' }));
  assert.equal((await rollback.readPage('p1', id)).entries[0].text, 'he');
  await assert.rejects(() => rollback.ingest('p1', [event({ text: 'refused' })]), { code: 'history_rollback_read_only' });
});

test('R1A1-F2: unacknowledged native command stays pending and recovers through receipts', async (t) => {
  const root = makeRoot('native-recovery-');
  let parts = await bootParts({ root, wrapStore: (store) => ({ ...store,
    mutateNativeSubagents: async () => { throw Object.assign(new Error('lost transport'), { code: 'unknown_commit' }); },
    resolveUnknown: async () => { throw new Error('receipt transport unavailable'); },
  }) });
  t.after(async () => { await parts.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(() => serviceFor(parts.adapter).ingest('p1', [event()]), { code: 'history_commit_unknown' });
  assert.equal(parts.pendingBuffer.stats().entries, 1);
  await parts.close();
  parts = await bootParts({ root });
  const recovery = await parts.backend.recoverPending();
  assert.deepEqual(recovery.unresolved, []);
  assert.equal(parts.pendingBuffer.stats().entries, 0);
  const service = serviceFor(parts.adapter);
  const id = (await service.list('p1')).subagents[0].id;
  assert.equal((await service.readPage('p1', id)).entries[0].text, 'he');
});

test('R1A1-F2: the unopened facade fails closed on an invalid backend marker', async (t) => {
  const { setChatHistoryAdapterForTests } = await import('../lib/persist/chat-history-service.js');
  setChatHistoryAdapterForTests(null);
  const dir = resolveDataPath('storage-control'); fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, 'history-backend.json'); fs.writeFileSync(marker, '{invalid');
  t.after(() => { fs.rmSync(marker, { force: true }); setChatHistoryAdapterForTests(null); });
  const service = createNativeSubagentService({ getParent: async (id) => ({ id, workspaceId: 'ws-1' }) });
  await assert.rejects(() => service.ingest('p1', [event()]), { code: 'history_backend_marker_invalid' });
});

test('R1A1-F2: parent retention trims native blocks and preserves input deduplication', async (t) => {
  const root = makeRoot('native-retention-'); const parts = await bootParts({ root });
  t.after(async () => { await parts.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const service = serviceFor(parts.adapter);
  await service.ingest('p1', [event(), event({ nativeMessageId: 'm2', text: 'second' })]);
  const agent = (await service.list('p1')).subagents[0];
  const state = await parts.baseStore.readRevision({ chatId: 'p1', datasetGeneration: GENERATION, anyEpoch: true });
  await parts.baseStore.trim({ chatId: 'p1', datasetGeneration: GENERATION, chatEpoch: state.chatEpoch, keepLast: 1, commandId: 'native-retention-1' });
  assert.deepEqual((await service.readPage('p1', agent.id)).entries.map((e) => e.text), ['second']);
  assert.equal((await service.ingest('p1', [event()])).applied, 0);
  assert.equal((await service.get('p1', agent.id)).completeness, 'partial');
});

test('R1A1-F2: native and ordinary legacy writers respect the existing maintenance lease', async (t) => {
  const { acquireLease } = await import('../lib/backup/offline/control-dir.js');
  const { createLegacyHistoryBackend } = await import('../lib/persist/chat-history-backend-legacy.js');
  const adapter = createChatHistoryAdapter({ backend: createLegacyHistoryBackend(), kind: 'legacy' });
  const lease = acquireLease(resolveDataPath('storage-control'), 'native-test-maintenance');
  t.after(() => lease.release());
  await assert.rejects(() => serviceFor(adapter).ingest('p1', [event({ nativeMessageId: 'blocked' })]), { code: 'LEASE_HELD' });
  assert.throws(() => legacy.appendChatHistoryEvents('p1', '', [{ rec: { kind: 'localUser', text: 'blocked' } }]), { code: 'LEASE_HELD' });
});

test('R1A1-F2: concurrent legacy processes never overwrite a newer native projection', async (t) => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = makeRoot('native-processes-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (producer) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/native-subagent-legacy-writer.mjs', import.meta.url)), producer], {
      env: { ...process.env, CRETLI_DATA_DIR: root, CRETLI_TEST_DATA_DIR: root, CURSOR_REMOTE_DATA_DIR: root, CURSOR_REMOTE_TEST_DATA_DIR: root },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errors = ''; child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('error', reject); child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(errors)));
  });
  await Promise.all([run('agent-a'), run('agent-b')]);
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'chat-history', 'parent-1.json'), 'utf8')).nativeSubagents;
  assert.equal(Object.keys(doc.agents).length, 2);
  assert.equal(Object.values(doc.entries).flat().length, 40);
  for (const entries of Object.values(doc.entries)) assert.deepEqual(entries.map((entry) => entry.seq), Array.from({ length: 20 }, (_, index) => index + 1));
});
