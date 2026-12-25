import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DECISION_STALE_ARCHIVE_INTERVAL_MS,
  DECISION_STALE_ARCHIVE_JITTER_MS,
  decisionStaleArchiveJob,
  isDecisionExpired,
  runDecisionStaleArchiveSweep,
  sweepStaleDecisions,
} from '../lib/decisions/decision-stale-archive-worker.js';
import {
  changeDecision,
  closeDecisionStores,
  createDecision,
  getDecision,
  listDecisionEvents,
  listPendingDecisionWorkspaces,
} from '../lib/decisions/decision-store.js';
import { formatDecisionScopeVersion } from '../lib/decisions/decision-request.js';
import { loadDecisionFreshness } from '../lib/decisions/decision-explain.js';
import { createPeriodicJobRunner } from '../lib/periodic-job-runner.js';

const NOW = Date.parse('2026-11-29T15:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

function makeCard(overrides = {}) {
  return {
    id: overrides.id || '11111111-1111-4111-8111-111111111111',
    kind: overrides.kind || 'needs_human',
    status: overrides.status || 'pending',
    revision: overrides.revision ?? 1,
    workspaceFolder: overrides.workspaceFolder || '/ws/alpha',
    createdAt: overrides.createdAt || '2026-11-29T10:00:00.000Z',
    expiresAt: overrides.expiresAt ?? null,
    onTimeout: overrides.onTimeout || 'nothing',
    subject: overrides.subject || { chatId: 'chat-1', updatedAt: '2026-11-29T10:00:00.000Z' },
    relations: overrides.relations,
  };
}

test('isDecisionExpired handles past, exact boundary, future, missing, and invalid dates', () => {
  assert.equal(isDecisionExpired({ expiresAt: '2026-11-29T14:59:59.999Z' }, NOW), true);
  assert.equal(isDecisionExpired({ expiresAt: '2026-11-29T15:00:00.000Z' }, NOW), true);
  assert.equal(isDecisionExpired({ expiresAt: '2026-11-29T15:00:00.001Z' }, NOW), false);
  assert.equal(isDecisionExpired({ expiresAt: null }, NOW), false);
  assert.equal(isDecisionExpired({ expiresAt: '' }, NOW), false);
  assert.equal(isDecisionExpired({ expiresAt: 'not-a-date' }, NOW), false);
});

test('sweepStaleDecisions archives expired cards without executing onTimeout and skips non-expired/invalid ones', async () => {
  const archived = [];
  const cards = [
    makeCard({ id: 'exp-past', expiresAt: '2026-11-29T14:00:00.000Z', onTimeout: 'reject' }),
    makeCard({ id: 'exp-eq', expiresAt: NOW_ISO, onTimeout: 'nothing' }),
    makeCard({ id: 'exp-future', expiresAt: '2026-11-29T16:00:00.000Z' }),
    makeCard({ id: 'exp-none', expiresAt: null }),
    makeCard({ id: 'exp-bad', expiresAt: 'invalid-timestamp' }),
  ];

  const counts = await sweepStaleDecisions({
    dataDir: '/tmp/unused',
    now: NOW,
    listWorkspaces: async () => ['/ws/alpha'],
    listPending: async () => ({ items: cards }),
    getTodo: async () => null,
    changeDecision: async (_dir, id, rev, status, details, fromStatus, event) => {
      archived.push({ id, rev, status, details, fromStatus, event });
      return { id, status, revision: rev + 1, ...details };
    },
  });

  assert.deepEqual(counts, { scanned: 5, archived: 2, skipped: 3, errors: 0 });
  assert.deepEqual(archived.map((a) => a.id), ['exp-past', 'exp-eq']);
  for (const item of archived) {
    assert.equal(item.status, 'stale');
    assert.equal(item.fromStatus, 'pending');
    assert.equal(item.details.staleReason, 'expired');
    assert.equal(item.details.archivedAt, NOW_ISO);
    assert.deepEqual(item.details.archivedBy, { kind: 'periodic-worker' });
    assert.equal(item.event.type, 'stale_archived');
    assert.equal(item.event.key, 'archived:periodic-worker');
  }
});

test('sweepStaleDecisions covers all freshness reasons, preserves current and already-done integration cards', async () => {
  const createdAt = '2026-11-29T10:00:00.000Z';
  const after = '2026-11-29T11:00:00.000Z';

  const todosById = new Map([
    ['t-done-after', { id: 't-done-after', status: 'done', activity: [{ kind: 'status_changed', from: 'doing', to: 'done', at: after }] }],
    ['t-status-moved', { id: 't-status-moved', status: 'deferred', activity: [{ kind: 'status_changed', from: 'ready', to: 'deferred', at: after }] }],
    ['t-integ-changed', { id: 't-integ-changed', status: 'done', integration: { state: 'integrated' }, activity: [{ kind: 'integration_changed', from: 'awaiting', to: 'integrated', at: after }] }],
    ['t-blocker-cleared', { id: 't-blocker-cleared', status: 'idea', blockedReason: '', activity: [] }],
    ['t-scope-changed', { id: 't-scope-changed', title: 'Updated title', body: 'New body', status: 'idea', plan: { markdownUpdatedAt: after }, activity: [] }],
    ['t-current', { id: 't-current', status: 'doing', activity: [] }],
    ['t-integ-already-done', { id: 't-integ-already-done', status: 'done', integration: { state: 'awaiting' }, activity: [] }],
  ]);

  const oldScope = formatDecisionScopeVersion(['t-scope-changed'], new Map([
    ['t-scope-changed', { id: 't-scope-changed', title: 'Old title', body: 'Old body', plan: { markdownUpdatedAt: createdAt } }],
  ]));

  const cards = [
    makeCard({ id: 'c-missing', createdAt, subject: { todoId: 't-gone', updatedAt: createdAt } }),
    makeCard({ id: 'c-done', createdAt, subject: { todoId: 't-done-after', updatedAt: createdAt } }),
    makeCard({ id: 'c-moved', createdAt, subject: { todoId: 't-status-moved', updatedAt: createdAt } }),
    makeCard({ id: 'c-integ-changed', kind: 'integration', createdAt, subject: { todoId: 't-integ-changed', updatedAt: createdAt } }),
    makeCard({ id: 'c-blocker', kind: 'needs_human', createdAt, subject: { todoId: 't-blocker-cleared', updatedAt: createdAt }, relations: { structured: true, todoIds: ['t-blocker-cleared'] } }),
    makeCard({ id: 'c-scope', kind: 'needs_human', createdAt, subject: { todoId: 't-scope-changed', updatedAt: createdAt }, relations: { todoIds: ['t-scope-changed'], scopeVersion: oldScope } }),
    makeCard({ id: 'c-current', createdAt, subject: { todoId: 't-current', updatedAt: createdAt } }),
    makeCard({ id: 'c-integ-current', kind: 'integration', createdAt, subject: { todoId: 't-integ-already-done', updatedAt: createdAt } }),
    makeCard({ id: 'c-no-todo', createdAt, subject: { chatId: 'chat-only', updatedAt: createdAt } }),
  ];

  const reasonsById = new Map();
  const counts = await sweepStaleDecisions({
    dataDir: '/tmp/unused',
    now: NOW,
    listWorkspaces: async () => ['/ws/alpha'],
    listPending: async () => ({ items: cards }),
    getTodo: async (_dir, _ws, id) => todosById.get(id) || null,
    changeDecision: async (_dir, id, rev, status, details) => {
      reasonsById.set(id, details.staleReason);
      return { id, status, revision: rev + 1, ...details };
    },
  });

  assert.deepEqual(counts, { scanned: 9, archived: 6, skipped: 3, errors: 0 });
  assert.equal(reasonsById.get('c-missing'), 'todo_missing');
  assert.equal(reasonsById.get('c-done'), 'todo_done');
  assert.equal(reasonsById.get('c-moved'), 'todo_status_changed');
  assert.equal(reasonsById.get('c-integ-changed'), 'integration_changed');
  assert.equal(reasonsById.get('c-blocker'), 'blocker_cleared');
  assert.equal(reasonsById.get('c-scope'), 'scope_changed');
  assert.equal(reasonsById.has('c-current'), false);
  assert.equal(reasonsById.has('c-integ-current'), false);
  assert.equal(reasonsById.has('c-no-todo'), false);
});

test('strict freshness mode and worker isolate todo read errors instead of marking todo_missing, and cache repeated reads', async () => {
  await assert.rejects(
    () => loadDecisionFreshness('/tmp/unused', makeCard({ subject: { todoId: 't-err', updatedAt: '1' } }), {
      strict: true,
      getTodo: async () => { throw new Error('disk_io_error'); },
    }),
    /disk_io_error/,
  );

  let sharedReads = 0;
  const archived = [];
  const counts = await sweepStaleDecisions({
    dataDir: '/tmp/unused',
    now: NOW,
    listWorkspaces: async () => ['/ws/a', '/ws/b'],
    listPending: async (_dir, ws) => ({
      items: ws === '/ws/a'
        ? [
          makeCard({ id: 'a1', workspaceFolder: '/ws/a', subject: { todoId: 'shared', updatedAt: '1' } }),
          makeCard({ id: 'a2', workspaceFolder: '/ws/a', subject: { todoId: 'shared', updatedAt: '1' } }),
          makeCard({ id: 'a-err', workspaceFolder: '/ws/a', subject: { todoId: 'boom', updatedAt: '1' } }),
        ]
        : [
          makeCard({ id: 'b-expired', workspaceFolder: '/ws/b', expiresAt: '2026-11-29T12:00:00.000Z' }),
        ],
    }),
    getTodo: async (_dir, _ws, id) => {
      if (id === 'boom') throw new Error('sqlite_busy');
      if (id === 'shared') {
        sharedReads += 1;
        return null;
      }
      return null;
    },
    changeDecision: async (_dir, id, rev, status, details) => {
      archived.push({ id, reason: details.staleReason });
      return { id, status, revision: rev + 1 };
    },
  });

  assert.equal(sharedReads, 1, 'same todo in one workspace sweep is read only once');
  assert.deepEqual(counts, { scanned: 4, archived: 3, skipped: 0, errors: 1 });
  assert.equal(archived.some((a) => a.id === 'a-err'), false, 'read error must never archive as todo_missing');
});

test('SQLite decision store integration: enumerates pending workspaces, persists metadata + audit event, handles CAS loss, and skips deciding cards', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-decision-stale-'));
  try {
    const expiredCard = await createDecision(dataDir, {
      kind: 'question',
      workspaceFolder: '/ws/one',
      title: 'Expired question',
      dedupeKey: 'q:expired',
      subject: { chatId: 'chat-1', updatedAt: '2026-11-29T10:00:00.000Z' },
      options: [
        { id: 'a', label: 'A', effect: 'Do A' },
        { id: 'b', label: 'B', effect: 'Do B' },
      ],
      expiresAt: '2026-11-29T12:00:00.000Z',
    });

    const decidingCard = await createDecision(dataDir, {
      kind: 'question',
      workspaceFolder: '/ws/one',
      title: 'Claimed card with old lease',
      dedupeKey: 'q:deciding',
      subject: { chatId: 'chat-2', updatedAt: '2026-11-29T10:00:00.000Z' },
      options: [
        { id: 'a', label: 'A', effect: 'Do A' },
        { id: 'b', label: 'B', effect: 'Do B' },
      ],
      expiresAt: '2026-11-29T01:00:00.000Z',
    });
    // Claim as deciding with an old lease — worker must never touch deciding cards.
    await changeDecision(dataDir, decidingCard.id, decidingCard.revision, 'deciding', {
      claimedAt: '2026-11-29T01:00:00.000Z',
    });

    const raceCard = await createDecision(dataDir, {
      kind: 'question',
      workspaceFolder: '/ws/two',
      title: 'Raced card',
      dedupeKey: 'q:race',
      subject: { chatId: 'chat-3', updatedAt: '2026-11-29T10:00:00.000Z' },
      options: [
        { id: 'a', label: 'A', effect: 'Do A' },
        { id: 'b', label: 'B', effect: 'Do B' },
      ],
      expiresAt: '2026-11-29T12:00:00.000Z',
    });

    const workspaces = await listPendingDecisionWorkspaces(dataDir);
    assert.deepEqual(workspaces, ['/ws/one', '/ws/two']);

    // Simulate a concurrent winner bumping raceCard before changeDecision runs.
    const counts = await sweepStaleDecisions({
      dataDir,
      now: NOW,
      changeDecision: async (dir, id, rev, status, details, fromStatus, event) => {
        if (id === raceCard.id) {
          await changeDecision(dir, raceCard.id, raceCard.revision, 'decided', { optionId: 'a', decidedAt: NOW_ISO });
        }
        return changeDecision(dir, id, rev, status, details, fromStatus, event);
      },
    });

    assert.deepEqual(counts, { scanned: 2, archived: 1, skipped: 1, errors: 0 });

    const storedExpired = await getDecision(dataDir, expiredCard.id);
    assert.equal(storedExpired.status, 'stale');
    assert.equal(storedExpired.staleReason, 'expired');
    assert.equal(storedExpired.archivedAt, NOW_ISO);
    assert.deepEqual(storedExpired.archivedBy, { kind: 'periodic-worker' });

    const events = await listDecisionEvents(dataDir, expiredCard.id);
    const archivedEvents = events.items.filter((e) => e.type === 'stale_archived');
    assert.equal(archivedEvents.length, 1);
    assert.equal(archivedEvents[0].snapshot.staleReason, 'expired');

    const storedDeciding = await getDecision(dataDir, decidingCard.id);
    assert.equal(storedDeciding.status, 'deciding', 'deciding cards must stay untouched');

    const storedRaced = await getDecision(dataDir, raceCard.id);
    assert.equal(storedRaced.status, 'decided', 'lost CAS must not overwrite decided card');
  } finally {
    await closeDecisionStores();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('periodic job definition, non-overlapping runner guard, and runtime boot registration', async () => {
  assert.equal(decisionStaleArchiveJob.id, 'decision_stale_archive');
  assert.equal(decisionStaleArchiveJob.intervalMs, DECISION_STALE_ARCHIVE_INTERVAL_MS);
  assert.equal(decisionStaleArchiveJob.jitterMs, DECISION_STALE_ARCHIVE_JITTER_MS);
  assert.equal(decisionStaleArchiveJob.isEnabled(), true);

  // Never-throwing wrapper returns null on fatal list failure.
  const failed = await runDecisionStaleArchiveSweep({
    listWorkspaces: async () => { throw new Error('store_down'); },
  });
  assert.equal(failed, null);

  // Runner prevents overlapping runs and surfaces only aggregate counters.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const runner = createPeriodicJobRunner({ now: () => NOW });
  runner.register({
    ...decisionStaleArchiveJob,
    run: async () => {
      await gate;
      return { scanned: 3, archived: 1, skipped: 2, errors: 0 };
    },
  });
  const first = runner.runNow('decision_stale_archive');
  const second = runner.runNow('decision_stale_archive');
  release();
  await Promise.all([first, second]);

  const status = runner.getJobsStatus().find((j) => j.id === 'decision_stale_archive');
  assert.equal(status.runs, 1);
  assert.equal(status.skipped, 1);
  assert.deepEqual(status.lastResult, { scanned: 3, archived: 1, skipped: 2, errors: 0 });

  const bootSrc = fs.readFileSync(new URL('../lib/delegation-runtime-boot.js', import.meta.url), 'utf8');
  assert.match(bootSrc, /decisionStaleArchiveJob/);
  assert.match(bootSrc, /periodicJobRunnerInstance\.register\(decisionStaleArchiveJob\)/);
});

test('only conversational questions expire after a completed human turn and a further prompt', async () => {
  const question = { ...makeCard({ kind: 'question' }), producer: 'chat-1' };
  const ws = question.workspaceFolder;
  const key = `request:${ws}:chat-1:${question.subject.updatedAt}`;
  const cards = [{}, { kind: 'permission' }, { kind: 'plan_approval' }, { humanOnly: true },
    { risk: 'high' }, { gateContext: {} }, { dedupeKey: 'question:chat-1:host' },
    { expiresAt: '2026-11-30T00:00:00Z' }, { producer: 'other' }, { status: 'deciding' },
    { subject: { ...question.subject, updatedAt: 'new' }, dedupeKey: `request:${ws}:chat-1:new`, createdAt: NOW_ISO },
  ].map((patch, i) => ({ ...question, id: String(i), dedupeKey: key, ...patch }));
  const first = { kind: 'localUser', text: 'More', createdAt: '2026-11-29T11:00:00Z' };
  const done = { kind: 'meta', variant: 'runFinished', payload: 'completed' };
  const next = { ...first, createdAt: NOW_ISO };
  async function check(records, expected) {
    const archived = [];
    let reads = 0;
    const counts = await sweepStaleDecisions({
      now: NOW, listWorkspaces: async () => [ws], listPending: async () => cards,
      readHistory: async (chatId) => {
        reads++;
        return { ok: true, chatId, events: records.map(rec => ({ rec })) };
      },
      changeDecision: async (_, id, revision, status, details, from) => {
        archived.push([id, status, details.staleReason, from]);
        return true;
      },
    });
    assert.equal(counts.errors, 0);
    assert.equal(reads, 1);
    assert.deepEqual(archived, expected ? [['0', 'stale', 'chat_continued', 'pending']] : []);
  }
  await check([first, done], false);
  await check([first, done, { ...next, origin: 'watcher' }], false);
  await check([first, { ...done, payload: 'failed' }, next], false);
  await check([first, done, next], true);
});

test('a sweep over many cards gives other work a turn between them', async () => {
  let turns = 0;
  let running = true;
  const count = () => { turns += 1; if (running) setImmediate(count); };
  setImmediate(count);
  const result = await sweepStaleDecisions({
    dataDir: '/tmp/unused',
    now: NOW,
    concurrency: 1,
    listWorkspaces: async () => ['/ws/alpha'],
    listPending: async () => ({ items: Array.from({ length: 12 }, (_, i) => makeCard({ id: `card-${i}`, relations: { todoIds: [`todo-${i}`] } })) }),
    getTodo: async (_dir, _ws, id) => ({ id, status: 'ready', activity: [] }),
    changeDecision: async () => null,
  });
  running = false;
  assert.equal(result.scanned, 12);
  assert.ok(turns >= 10, `expected a turn per card, got ${turns}`);
});
