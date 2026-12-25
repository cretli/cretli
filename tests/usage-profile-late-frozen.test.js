import './helpers/isolated-data-dir.js';
import './helpers/default-optional-harnesses.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgentRoomKernel } from '../lib/agent-harness/room-kernel.ts';
import { applyBillingAccountToUsagePartial } from '../lib/usage/billing-account-registry.ts';
import { bindRunProfile, inheritRunProfile, stageRunProfile } from '../lib/usage/run-profile.js';
import { resolvePinnedProfileScopes } from '../lib/usage/profile-scope.js';
import { pinNewChatProfile } from '../lib/integration-profiles/execution.js';
import { applyChatUpdates } from '../lib/persist/chats-backend-domain.js';
import { recordUsage } from '../lib/usage/usage-ledger.ts';
import { readUsageEvents, readUsageRun, deriveRunKey } from '../lib/persist/usage-persist.js';
import { buildHarnessRunUsage, recordHarnessUsageSnapshot } from '../lib/usage/harness-usage.ts';

const snap = (id, accountId, generation = 1) => ({ id, harness: 'codex', identityGeneration: generation, authMethod: 'codex-cli-chatgpt', endpoint: 'https://chatgpt.com', accountId });
const usageEvent = { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } };

function kernelWithRecorder() {
  const recorded = [];
  const kernel = createAgentRoomKernel({
    transport: 'codex',
    persistHistory: () => {},
    recordUsage: (partial) => { recorded.push(partial); return null; },
    captureRunEnd: () => {},
  });
  return { kernel, recorded };
}

test('production sdkEvent path: late usage of run A after run B started keeps profile A (G4)', () => {
  const { kernel, recorded } = kernelWithRecorder();
  const room = kernel.createRoomState({ sessionKey: 's1', chatId: 'chat-1' });
  stageRunProfile(room, snap('prof-a', 'acct-a'));
  kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-a' });
  stageRunProfile(room, snap('prof-b', 'acct-b'));
  kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-b' });
  kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'run-a', event: usageEvent });
  kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'run-b', event: usageEvent });
  kernel.broadcastRoom(room, { type: 'sdkEvent', event: usageEvent });
  const [late, current, implicit] = recorded.filter((p) => p.eventType === 'delta');
  assert.equal(late.runId, 'run-a');
  assert.equal(current.runId, 'run-b');
  assert.equal(implicit.runId, 'run-b');
  assert.equal(late.credentialProfileId, 'prof-a');
  assert.equal(late.accountId, 'acct-a');
  assert.equal(current.credentialProfileId, 'prof-b');
  assert.equal(implicit.credentialProfileId, 'prof-b');
});

test('late usage after more than 32 newer runs still resolves to A; explicit unknown run is unattributed (G5)', () => {
  const { kernel, recorded } = kernelWithRecorder();
  const room = kernel.createRoomState({ sessionKey: 's2', chatId: 'chat-2' });
  stageRunProfile(room, snap('prof-a', 'acct-a'));
  kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-a' });
  for (let i = 0; i < 50; i += 1) {
    stageRunProfile(room, snap('prof-b', 'acct-b'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: `run-b-${i}` });
  }
  kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'run-a', event: usageEvent });
  kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'run-never-seen', event: usageEvent });
  const [late, unknown] = recorded.filter((p) => p.eventType === 'delta');
  assert.equal(late.credentialProfileId, 'prof-a');
  assert.equal(late.accountId, 'acct-a');
  assert.equal(unknown.credentialProfileId, undefined);
  assert.equal(unknown.billingIdentityUnresolved, true);
  // The unresolved event never reaches host/current-binding billing resolution.
  const applied = applyBillingAccountToUsagePartial({ ...unknown, accountId: 'acct-b' }, {});
  assert.equal(applied.accountId, undefined);
  assert.equal(applied.billingAccountIdentityStatus, 'pending_identity');
  // The finished run event of A also keeps A.
  assert.equal(buildHarnessRunUsage(room, 'codex', { runId: 'run-a', status: 'completed' }).credentialProfileId, 'prof-a');
});

test('a run the room starts by itself keeps the profile of the previous run', () => {
  const { kernel, recorded } = kernelWithRecorder();
  const room = kernel.createRoomState({ sessionKey: 's4', chatId: 'chat-4' });
  stageRunProfile(room, snap('prof-a', 'acct-a'));
  kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-a' });
  inheritRunProfile(room);
  kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-follow-up' });
  kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'run-follow-up', event: usageEvent });
  assert.equal(recorded.find((p) => p.eventType === 'delta').credentialProfileId, 'prof-a');
  // A snapshot staged by the accept path wins.
  stageRunProfile(room, snap('prof-b', 'acct-b'));
  inheritRunProfile(room);
  assert.equal(room._pendingRunProfile.id, 'prof-b');
});

test('a room without profiled runs keeps legacy behaviour for explicit run ids', () => {
  const { kernel, recorded } = kernelWithRecorder();
  const room = kernel.createRoomState({ sessionKey: 's3', chatId: 'chat-3' });
  kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-x' });
  kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'run-other', event: usageEvent });
  const [event] = recorded.filter((p) => p.eventType === 'delta');
  assert.equal(event.billingIdentityUnresolved, undefined);
});

test('pinned scopes use the frozen chat snapshot, not a re-bound registry (G6)', () => {
  const registryA = { profiles: [{ id: 'p1', harness: 'codex', identityGeneration: 1, authMethod: 'codex-cli-chatgpt', billingAccountId: 'acct-A' }], defaults: { codex: 'p1' } };
  const pin = pinNewChatProfile({ harness: 'codex', registry: registryA });
  assert.equal(pin.credentialProfileSnapshot.accountId, 'acct-A');
  const chat = { ...pin };
  // The registry now binds p1 to another account.
  const registryB = { profiles: [{ ...registryA.profiles[0], billingAccountId: 'acct-B' }], defaults: { codex: 'p1' } };
  const scopes = resolvePinnedProfileScopes(chat, { transport: 'codex', registry: registryB });
  assert.equal(scopes.codex.accountId, 'acct-A');
  // A different generation fails closed (unknown account), never the new binding.
  const stale = resolvePinnedProfileScopes({ ...chat, credentialProfileGeneration: 2 }, { transport: 'codex', registry: registryB });
  assert.equal(stale.codex.accountId, '');
});

test('chat snapshot update is accepted only for the same pinned profile', () => {
  const chats = [{ id: 'c', credentialProfileId: 'p1', credentialProfileSnapshot: snap('p1', 'acct-A') }];
  applyChatUpdates(chats, 0, 'c', { credentialProfileSnapshot: snap('p2', 'acct-evil') });
  assert.equal(chats[0].credentialProfileSnapshot.accountId, 'acct-A');
  applyChatUpdates(chats, 0, 'c', { credentialProfileSnapshot: snap('p1', 'acct-C') });
  assert.equal(chats[0].credentialProfileSnapshot.accountId, 'acct-C');
});


test('kernel late A keeps ledger run identity, dedup and coverage separate from unmeasured B', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-late-run-ledger-'));
  const recorded = [];
  const kernel = createAgentRoomKernel({ transport: 'codex', persistHistory: () => {}, captureRunEnd: () => {}, recordUsage: (partial) => { recorded.push(partial); return recordUsage(partial, { dataDir }); } });
  const room = kernel.createRoomState({ sessionKey: 'durable-late', chatId: '' });
  try {
    stageRunProfile(room, snap('prof-a', 'acct-a'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'ledger-a', sessionId: 'session-a' });
    stageRunProfile(room, snap('prof-b', 'acct-b'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'ledger-b', sessionId: 'session-b' });
    const late = { type: 'sdkEvent', runId: 'ledger-a', event: { ...usageEvent, eventId: 'same-provider-event', final: true } };
    kernel.broadcastRoom(room, late);
    kernel.broadcastRoom(room, late);
    assert.equal(room._runHadMeasurement, false, 'late A cannot prove measurement for B');
    assert.equal(room._runOutputTokens, 0);
    assert.equal(room._runUsageReports, 0);
    const finishA = { type: 'sdkRunFinished', runId: 'ledger-a', status: 'completed' };
    kernel.broadcastRoom(room, finishA);
    kernel.broadcastRoom(room, finishA);
    assert.equal(room._runFinishedRecorded, false, 'a finish for A cannot finish B');
    const aDeltas = recorded.filter((p) => p.eventType === 'delta');
    assert.ok(aDeltas.every((p) => p.runId === 'ledger-a' && p.sourceSessionId === 'session-a' && p.credentialProfileId === 'prof-a' && p.accountId === 'acct-a'));
    assert.equal(recorded.filter((p) => p.eventType === 'run' && p.runId === 'ledger-a').length, 1);
    assert.equal(buildHarnessRunUsage(room, 'codex', { runId: 'ledger-b' }).measurementPresent, false);
    // The provider may reuse an event id across runs; A's dedup must not consume B's event.
    kernel.broadcastRoom(room, { ...late, runId: 'ledger-b', event: { ...late.event, usage: { input_tokens: 7, output_tokens: 2 } } });
    kernel.broadcastRoom(room, { type: 'sdkRunFinished', runId: 'ledger-b', status: 'completed' });
    const events = readUsageEvents({ dataDir });
    const a = events.filter((e) => e.eventType === 'delta' && e.runId === 'ledger-a');
    const b = events.filter((e) => e.eventType === 'delta' && e.runId === 'ledger-b');
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.equal(a[0].tokens.textInput, 10);
    assert.equal(b[0].tokens.textInput, 7);
    assert.notEqual(a[0].logicalEventKey, b[0].logicalEventKey);
    const bFinish = recorded.find((p) => p.eventType === 'run' && p.runId === 'ledger-b');
    assert.equal(bFinish.coverage.expectedRequests, 1, 'B counts only its own report');
    assert.equal(bFinish.coverage.proof, true);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('cumulative late A snapshots have their own durable baseline and never subtract from B', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-late-baseline-'));
  const { kernel } = kernelWithRecorder();
  const room = kernel.createRoomState({ sessionKey: 'snapshot-room', chatId: '' });
  const recorded = [];
  const record = (partial) => { recorded.push(partial); return recordUsage(partial, { dataDir }); };
  try {
    room._currentTurnId = 'turn-a';
    room._contextEpoch = 1;
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'snapshot-a', sessionId: 'source-a' });
    recordHarnessUsageSnapshot(room, 'sdk', { inputTokens: 100 }, record);
    room._currentTurnId = 'turn-b';
    room._contextEpoch = 2;
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'snapshot-b', sessionId: 'source-b' });
    recordHarnessUsageSnapshot(room, 'sdk', { inputTokens: 150 }, record, { runId: 'snapshot-a' });
    assert.equal(room._runHadMeasurement, false);
    recordHarnessUsageSnapshot(room, 'sdk', { inputTokens: 150 }, record, { runId: 'snapshot-a' });
    recordHarnessUsageSnapshot(room, 'sdk', { inputTokens: 80 }, record, { runId: 'snapshot-b' });
    const rows = readUsageEvents({ dataDir }).filter((e) => e.eventType === 'delta');
    assert.equal(rows.filter((e) => e.runId === 'snapshot-a').reduce((n, e) => n + e.tokens.textInput, 0), 150);
    assert.equal(rows.filter((e) => e.runId === 'snapshot-b').reduce((n, e) => n + e.tokens.textInput, 0), 80);
    assert.equal(JSON.parse(recorded[1].baselineKey)[2], 'snapshot-a');
    assert.equal(JSON.parse(recorded[1].baselineKey)[4], 'source-a');
    assert.equal(JSON.parse(recorded[1].baselineKey)[5], 'turn-a');
    assert.equal(JSON.parse(recorded[1].baselineKey)[6], '1');
    assert.notEqual(recorded[0].baselineKey, recorded.at(-1).baselineKey);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});


test('a final measurement for ended A corrects only A while B finishes missing', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-late-final-'));
  const kernel = createAgentRoomKernel({ transport: 'codex', persistHistory: () => {}, captureRunEnd: () => {}, recordUsage: (partial) => recordUsage(partial, { dataDir }) });
  const room = kernel.createRoomState({ sessionKey: 'late-final', chatId: '' });
  try {
    stageRunProfile(room, snap('prof-a', 'acct-a'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'ended-a' });
    kernel.broadcastRoom(room, { type: 'sdkRunFinished', runId: 'ended-a', status: 'completed' });
    stageRunProfile(room, snap('prof-b', 'acct-b'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'active-b' });
    kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'ended-a', event: { ...usageEvent, eventId: 'late-final-a', final: true } });
    kernel.broadcastRoom(room, { type: 'sdkRunFinished', runId: 'active-b', status: 'completed' });
    const run = (runId) => readUsageRun(deriveRunKey({ harness: 'codex', runId, sourceSessionId: 'late-final' }), { dataDir });
    assert.equal(run('ended-a').measurementPresent, true);
    assert.equal(run('ended-a').completeness, 'complete');
    assert.equal(run('active-b').measurementPresent, false);
    assert.equal(run('active-b').completeness, 'missing');
    assert.equal(readUsageEvents({ dataDir }).filter((e) => e.eventType === 'run').length, 2);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('late sdkEvent/sdkRunFinished of run A use run A context for history stamping and run-end capture (G7)', async () => {
  const { addRunEndListener } = await import('../lib/usage/run-end-snapshot.js');
  const captured = [];
  const unsubscribe = addRunEndListener((snapshot, input) => captured.push({ snapshot, input, modelAtCapture: input.room.modelId, sessionAtCapture: input.room.sessionKey }));
  const outgoing = [];
  const recorded = [];
  const kernel = createAgentRoomKernel({
    transport: 'codex',
    persistHistory: () => {},
    recordUsage: (partial) => { recorded.push(partial); return null; },
    // Production capture (not replaced): listeners observe what it receives.
    usageDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'g7-')),
    afterBroadcast: (_room, payload) => outgoing.push(payload),
    notifyRunFinished: () => { notified.push(1); },
  });
  const notified = [];
  try {
    const room = kernel.createRoomState({ sessionKey: 'sess-a', chatId: 'chat-g7', modelId: 'model-a' });
    room._contextEpoch = 1;
    stageRunProfile(room, snap('prof-a', 'acct-a'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-a' });
    // Run B starts with another session/model/epoch.
    room.sessionKey = 'sess-b';
    room.modelId = 'model-b';
    room._contextEpoch = 7;
    stageRunProfile(room, snap('prof-b', 'acct-b'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'run-b' });
    const epochB = room._contextEpoch;
    const measuredModelB = room._measuredModel;
    outgoing.length = 0;
    kernel.broadcastRoom(room, { type: 'sdkEvent', runId: 'run-a', event: { type: 'usage', model: 'model-a-other', usage: { input_tokens: 10, output_tokens: 5 } } });
    const lateEvent = outgoing.find((p) => p.type === 'sdkEvent');
    assert.equal(lateEvent.event.usageMeta.contextEpoch, 1, 'history epoch is run A, not B');
    assert.equal(room._contextEpoch, epochB, 'late A never advances run B epoch');
    assert.equal(room._measuredModel, measuredModelB, 'late A model never becomes B measured model');
    kernel.broadcastRoom(room, { type: 'sdkRunFinished', runId: 'run-a', status: 'error', result: 'boom' });
    assert.equal(captured.length, 1);
    const [hit] = captured;
    assert.equal(hit.snapshot.sessionId, 'sess-a');
    assert.equal(hit.snapshot.model, 'model-a');
    assert.notEqual(hit.input.room, room, 'capture gets a stable run-A context object');
    // The async callback holds that same object: B moving on later must not change it.
    room.modelId = 'model-c';
    assert.equal(hit.input.room.modelId, 'model-a');
    // Run B is untouched: still active, no lifecycle/push/hold effects from the stale finish.
    assert.equal(room._runId, 'run-b');
    assert.equal(notified.length, 0);
    assert.equal(outgoing.some((p) => p.type === 'sdkRunFinished'), false, 'stale finish does not drive afterBroadcast lifecycle');
  } finally {
    unsubscribe();
  }
});

test('G8 normal finish A and archived replays share capture ownership and limit side effects', async () => {
  const { captureRunEnd, addRunEndListener } = await import('../lib/usage/run-end-snapshot.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'g8-capture-'));
  const captures = [];
  const limits = [];
  const unsubscribe = addRunEndListener((snapshot) => captures.push(snapshot.runId));
  const kernel = createAgentRoomKernel({
    transport: 'codex', usageDataDir: dataDir, persistHistory: () => {}, recordUsage: () => null,
    captureRunEnd: (input) => captureRunEnd({ ...input, onUsageLimit: (snapshot) => limits.push(snapshot.runId) }),
  });
  const finish = (room, runId) => kernel.broadcastRoom(room, {
    type: 'sdkRunFinished', runId, status: 'error', result: 'Usage limit reached. Try again later.',
  });
  try {
    const room = kernel.createRoomState({ sessionKey: 'g8-session', modelId: 'g8-model' });
    stageRunProfile(room, snap('g8-profile-a', 'g8-wallet-a'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'g8-a' });
    finish(room, 'g8-a');
    assert.deepEqual(captures, ['g8-a']);
    assert.deepEqual(limits, ['g8-a']);
    stageRunProfile(room, snap('g8-profile-b', 'g8-wallet-b'));
    kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: 'g8-b' });
    for (let i = 0; i < 3; i++) finish(room, 'g8-a');
    finish(room, 'g8-b');
    for (const id of ['g8-c', 'g8-d', 'g8-e']) {
      kernel.broadcastRoom(room, { type: 'sdkPromptStarted', runId: id });
      finish(room, 'g8-a');
      finish(room, 'g8-b');
    }
    assert.deepEqual(captures, ['g8-a', 'g8-b']);
    assert.deepEqual(limits, ['g8-a', 'g8-b']);
    const { readHarnessUsageLimitHistory } = await import('../lib/harness-usage-limits.js');
    const incidents = readHarnessUsageLimitHistory({ dataDir });
    assert.deepEqual(incidents.map((row) => [row.credentialProfileId, row.accountId, row.credentialProfileGeneration, row.authMethod]), [
      ['g8-profile-a', 'g8-wallet-a', 1, 'codex-cli-chatgpt'],
      ['g8-profile-b', 'g8-wallet-b', 1, 'codex-cli-chatgpt'],
    ]);
    const other = kernel.createRoomState({ sessionKey: 'g8-session', modelId: 'g8-model' });
    kernel.broadcastRoom(other, { type: 'sdkPromptStarted', runId: 'g8-a' });
    finish(other, 'g8-a');
    assert.deepEqual(captures, ['g8-a', 'g8-b', 'g8-a'], 'different rooms own independent captures');
  } finally { unsubscribe(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
