import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  RESTART_GRACE_DEFAULT_MS, clampRestartGraceMs, normalizeRestartMode, validateRestartGraceMs,
  runFastRestart, writeFastRestartParticipants, readFastRestartParticipants,
  setFastRestartParticipantState, confirmFastRestartInterrupt, pendingFastRestartChatIds, clearFastRestartParticipants, dispatchedFastRestartChatIds,
} from '../lib/restart-fast.js';

assert.equal(normalizeRestartMode(undefined), 'drain');
assert.equal(normalizeRestartMode('fast'), 'fast');
assert.throws(() => normalizeRestartMode('nope'), RangeError);
assert.equal(RESTART_GRACE_DEFAULT_MS, 75000);
assert.equal(clampRestartGraceMs(1), 20000);
assert.equal(clampRestartGraceMs(9e9), 300000);
assert.equal(clampRestartGraceMs('x'), 75000);
assert.equal(validateRestartGraceMs(10).ok, false);
assert.equal(validateRestartGraceMs(60000).ok, true);

function harness({ agentsAt, steerFail = false, paused = false }) {
  let t = 0; const log = [];
  let polls = 0;
  return {
    log,
    deps: {
      graceMs: 30000, pollMs: 1000,
      now: () => t, sleep: async (ms) => { t += ms; },
      listAgents: () => agentsAt(polls++, t),
      steer: async (a) => { log.push(`steer:${a.chatId}`); if (steerFail) throw new Error('boom'); },
      readNote: (a) => `note-${a.chatId}`,
      getWatcherPaused: () => paused,
      setWatcherPaused: (p) => log.push(`paused:${p}`),
      writeRecord: (r) => log.push(`record:${r.participants.length}:${r.previouslyPaused}`),
      triggerRestart: () => log.push('restart'),
    },
  };
}
const busy = { chatId: 'a', harness: 'claude', busy: true, canSteer: true };

// Ends early when agents go idle; restart only after the record write.
{
  const h = harness({ agentsAt: (n) => [{ ...busy, busy: n < 2 }] });
  const r = await runFastRestart(h.deps);
  assert.equal(r.timedOut, false);
  assert.deepEqual(h.log.filter((l) => l !== 'steer:a' && !l.startsWith('paused')), ['record:1:false', 'restart']);
  assert.equal(r.participants[0].unfinished, false);
  assert.equal(r.participants[0].note, 'note-a');
}
// Runs to the limit when an agent stays busy.
{
  const h = harness({ agentsAt: () => [busy] });
  const r = await runFastRestart(h.deps);
  assert.equal(r.timedOut, true);
  assert.equal(r.participants[0].unfinished, true);
}
// Persist first, then interrupt through the harness, and only then trigger restart.
{
  const h = harness({ agentsAt: () => [busy] });
  h.deps.interrupt = async (agent) => { h.log.push(`interrupt:${agent.chatId}`); return 'clean'; };
  const r = await runFastRestart(h.deps);
  assert.equal(r.participants[0].interrupted, true);
  assert.ok(h.log.indexOf('record:1:false') < h.log.indexOf('interrupt:a'));
  assert.ok(h.log.indexOf('interrupt:a') < h.log.indexOf('restart'));
}
// A human answer is never interrupted or added to the auto-resume record.
{
  const h = harness({ agentsAt: () => [{ ...busy, waitingForInput: true }] });
  h.deps.interrupt = async () => { throw new Error('must not interrupt'); };
  const r = await runFastRestart(h.deps);
  assert.deepEqual(r.participants, []);
  assert.equal(r.interruptErrors.length, 0);
}
// No-steer agents are not waited on; steer errors do not abort.
{
  const h = harness({ agentsAt: () => [{ ...busy, canSteer: false }] });
  const r = await runFastRestart(h.deps);
  assert.equal(r.timedOut, false);
  const h2 = harness({ agentsAt: () => [busy], steerFail: true });
  const r2 = await runFastRestart(h2.deps);
  assert.equal(r2.steerErrors.length, 1);
  assert.ok(h2.log.includes('restart'));
}
// Every steer gets the same bounded phase, so several stuck chats cannot hold the restart indefinitely.
{
  const agents = ['a', 'b', 'c'].map((chatId) => ({ ...busy, chatId }));
  const h = harness({ agentsAt: () => agents });
  const called = [];
  h.deps.steer = (agent) => { called.push(agent.chatId); return new Promise(() => {}); };
  h.deps.steerTimeoutMs = 20;
  const result = await runFastRestart(h.deps);
  assert.deepEqual(called, ['a', 'b', 'c']);
  assert.equal(result.steerErrors.length, 3);
  assert.ok(result.steerErrors.every((entry) => entry.error === 'restart_steer_timeout'));
  assert.ok(h.log.includes('restart'));
}
// Failed and timed-out interrupts stay durably unconfirmed, while a successful one is confirmed.
{
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE recovery_meta(key TEXT PRIMARY KEY, value TEXT)');
  const agents = ['failed', 'stuck', 'forced', 'clean'].map((chatId) => ({ ...busy, chatId, canSteer: false }));
  const h = harness({ agentsAt: () => agents });
  h.deps.writeRecord = (record) => writeFastRestartParticipants(db, record);
  h.deps.confirmInterrupt = (agent) => confirmFastRestartInterrupt(db, agent.chatId);
  h.deps.interruptTimeoutMs = 20;
  let cleanInterrupted = false;
  h.deps.interrupt = (agent) => {
    if (agent.chatId === 'failed') throw new Error('adapter_failed');
    if (agent.chatId === 'stuck') return new Promise(() => {});
    if (agent.chatId === 'forced') return Promise.resolve('forced');
    cleanInterrupted = true;
    return Promise.resolve('clean');
  };
  h.deps.listAgents = () => agents.map((agent) => ({ ...agent, busy: agent.chatId !== 'clean' || !cleanInterrupted }));
  const result = await runFastRestart(h.deps);
  const statuses = Object.fromEntries(readFastRestartParticipants(db).participants.map((p) => [p.chatId, p.interruptStatus]));
  assert.deepEqual(statuses, { failed: 'unconfirmed', stuck: 'unconfirmed', forced: 'unconfirmed', clean: 'confirmed' });
  assert.deepEqual(result.interruptErrors.map((e) => e.error).sort(), ['adapter_failed', 'restart_interrupt_forced', 'restart_interrupt_timeout']);
  assert.ok(h.log.includes('restart'));
}
// No restart is scheduled if the participant record was not persisted.
{
  const h = harness({ agentsAt: () => [{ ...busy, canSteer: false }] });
  let interrupted = false;
  h.deps.writeRecord = () => { throw new Error('store_failed'); };
  h.deps.interrupt = async () => { interrupted = true; };
  await assert.rejects(() => runFastRestart(h.deps), /store_failed/);
  assert.equal(interrupted, false);
  assert.ok(!h.log.includes('restart'));
}
// A stalled Watcher pause aborts before any chat or restart is touched.
{
  const h = harness({ agentsAt: () => [busy] });
  h.deps.pauseTimeoutMs = 20;
  h.deps.setWatcherPaused = () => new Promise(() => {});
  await assert.rejects(() => runFastRestart(h.deps), /restart_pause_timeout/);
  assert.ok(!h.log.includes('restart'));
}
// Previously paused watcher is recorded and not re-paused.
{
  const h = harness({ agentsAt: () => [], paused: true });
  const r = await runFastRestart(h.deps);
  assert.equal(r.previouslyPaused, true);
  assert.ok(!h.log.includes('paused:true'));
}

// Participant record lifecycle, independent of the restartIntent key.
{
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE recovery_meta(key TEXT PRIMARY KEY, value TEXT)');
  writeFastRestartParticipants(db, { previouslyPaused: false, participants: [{ chatId: 'a', unfinished: true }, { chatId: 'b' }] });
  db.prepare("INSERT OR REPLACE INTO recovery_meta(key, value) VALUES('restartIntent', '{}')").run();
  db.prepare("DELETE FROM recovery_meta WHERE key = 'restartIntent'").run();
  assert.equal(readFastRestartParticipants(db).participants.length, 2);
  assert.deepEqual([...pendingFastRestartChatIds(db)].sort(), ['a', 'b']);
  setFastRestartParticipantState(db, 'a', 'dispatched');
  assert.ok(!pendingFastRestartChatIds(db).has('a'), 'dispatched is held by liveness, not by the pending set');
  assert.ok(dispatchedFastRestartChatIds(db).has('a'));
  assert.equal(clearFastRestartParticipants(db), false);
  setFastRestartParticipantState(db, 'a', 'done');
  setFastRestartParticipantState(db, 'b', 'failed');
  assert.equal(pendingFastRestartChatIds(db).size, 0);
  assert.equal(clearFastRestartParticipants(db), true);
  assert.equal(readFastRestartParticipants(db), null);
  // TTL
  writeFastRestartParticipants(db, { participants: [{ chatId: 'a' }] }, { now: 0 });
  assert.equal(readFastRestartParticipants(db, { now: 1e12 }), null);
}
console.log('restart-fast tests passed');
