// Listing open decision cards must not read the decided history: the pending list is an index range on
// (workspace_key, status), and the history aggregates come from a worker-local projection that is not rebuilt
// on every request (lib/storage/decisions-store.js).
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import { openStorageDb } from '../lib/storage/db-lifecycle.js';
import { bindDatasetGeneration } from '../lib/storage/dataset-binding.js';
import { DatabaseSync } from 'node:sqlite';
import { commands, queries } from '../lib/storage/decisions-store.js';
import { computeRequestDigest, RECEIPT_ENVELOPE_VERSION } from '../lib/storage/command-receipts.js';
import { DECISIONS_DATASET_GENERATION, DECISIONS_STORE_FILE, decisionsStoreDir } from '../lib/persist/decisions-runtime.js';
import { antiReflexState, readAutonomyState, recommendationStreak } from '../lib/decisions/decision-autonomy.js';
import { closeDecisionStores } from '../lib/decisions/decision-store.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';

const workspace = makeTempDir('cretli-decisions-perf-');
const other = makeTempDir('cretli-decisions-perf-other-');
const today = new Date().toISOString().slice(0, 10);
const HISTORY = 3000;
const OPEN = 50;
const options = [{ id: 'yes', label: 'Yes', effect: 'Yes' }, { id: 'no', label: 'No', effect: 'No' }];

/** Seeded documents, kept to compute the reference results the old full-history code produced. */
const docs = [];
function seed() {
  fs.mkdirSync(decisionsStoreDir(dataDir), { recursive: true, mode: 0o700 });
  const handle = openStorageDb({ dir: decisionsStoreDir(dataDir), filename: DECISIONS_STORE_FILE, create: true });
  bindDatasetGeneration(handle.db, DECISIONS_DATASET_GENERATION);
  const insert = handle.db.prepare('INSERT INTO decisions (id, workspace_key, dedupe_key, status, revision, subject_updated_at, seq, doc_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  handle.db.exec('BEGIN');
  let seq = 0;
  const add = (doc) => {
    seq += 1;
    docs.push(doc);
    insert.run(doc.id, doc.workspaceFolder, doc.dedupeKey, doc.status, doc.revision, doc.subject.updatedAt, seq, JSON.stringify(doc));
  };
  for (let i = 0; i < HISTORY; i += 1) {
    const kind = i % 3 === 0 ? 'plan_approval' : 'question';
    const decidedAt = i % 50 === 0 ? `${today}T00:00:${String(i % 60).padStart(2, '0')}.000Z` : new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
    add({
      id: `hist-${i}`, kind, workspaceFolder: i % 10 === 0 ? other : workspace, dedupeKey: `hist:${i}`, status: 'decided', revision: 3,
      subject: kind === 'plan_approval' ? { todoId: `todo-${i % 40}`, planRevision: `rev-${i % 7}`, updatedAt: String(i) } : { chatId: `chat-${i}`, updatedAt: String(i) },
      options, recommended: 'yes', optionId: i % 9 === 0 ? 'no' : (kind === 'plan_approval' && i % 4 === 0 ? 'reject' : 'yes'),
      decidedAt, decidedBy: { kind: i % 5 === 0 ? 'auto' : 'human-session' }, decisionMeta: { gesture: i % 2 === 0 },
      ...(i % 11 === 0 ? { continuation: { status: i % 22 === 0 ? 'saved' : 'waiting', todoIds: [] } } : {}),
      createdAt: decidedAt, filler: 'x'.repeat(2000),
    });
  }
  for (let i = 0; i < OPEN; i += 1) {
    add({ id: `open-${i}`, kind: 'question', workspaceFolder: workspace, dedupeKey: `open:${i}`, status: 'pending', revision: 1,
      subject: { chatId: `open-chat-${i}`, updatedAt: '1' }, options, recommended: 'yes', title: `Open ${i}`, createdAt: new Date().toISOString(), producer: 'test' });
  }
  handle.db.prepare('UPDATE decision_meta SET revision = ? WHERE id = 1').run(seq);
  handle.db.exec('COMMIT');
  return handle;
}
const handle = seed();
const db = handle.db;
after(async () => { handle.close(); await closeDecisionStores(); });

/** Handler context that records every statement the handler prepares. */
function recordingCtx() {
  const sql = [];
  return { sql, ctx: { db, prepare: (text) => { sql.push(text); return db.prepare(text); } } };
}
/** EXPLAIN QUERY PLAN details of one statement (parameters bound to dummies). */
function plan(text) {
  const params = Array.from({ length: (text.match(/\?/g) || []).length }, () => 'x');
  return db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params).map((row) => String(row.detail));
}
const readsDocs = (text) => /\bFROM decisions\b/.test(text) && /doc_json/.test(text);

test('pending list is an index range on workspace + status and never scans the table', () => {
  const { sql, ctx } = recordingCtx();
  const result = queries['decisions.list'](ctx, { workspaceFolder: workspace, status: 'pending' });
  assert.equal(result.items.length, OPEN);
  assert.ok(result.items.every((card) => card.status === 'pending'));
  const listSql = sql.filter(readsDocs);
  assert.equal(listSql.length, 1);
  const details = plan(listSql[0]);
  assert.ok(details.some((d) => /USING INDEX decisions_by_workspace \(workspace_key=\? AND status=\?\)/.test(d)), details.join(' | '));
  assert.ok(!details.some((d) => /^SCAN decisions\b/.test(d)), details.join(' | '));
});

test('one worker call projects pending views in requested order using the workspace index', () => {
  const { sql, ctx } = recordingCtx();
  const views = queries['decisions.pendingViews'];
  const { lists } = views(ctx, { homes: [other, workspace], view: 'badges' });
  assert.deepEqual(lists[0], []);
  assert.equal(lists[1].length, OPEN);
  assert.deepEqual(lists[1][0], { id: 'open-0', kind: 'question', status: 'pending' });
  assert.equal(sql.length, 1);
  assert.ok(plan(sql[0]).some(detail => detail.includes('USING INDEX decisions_by_workspace')));
  const [rows] = views(ctx, { homes: [workspace], view: 'pending' }).lists;
  assert.equal(rows[1].subject.chatId, 'open-chat-1');
  assert.ok(rows.every(row => !('options' in row) && !('recommended' in row)));
  assert.deepEqual(views(ctx, { homes: [], view: 'pending' }).lists, []);
});

test('history summary matches the full-history computation and is served from the projection afterwards', () => {
  const mine = docs.filter((d) => d.workspaceFolder === workspace);
  const planTodoIds = ['todo-0', 'todo-4', 'todo-8', 'todo-missing'];
  const first = recordingCtx();
  const summary = queries['decisions.summary'](first.ctx, { workspaceFolder: workspace, day: today, since: {}, planTodoIds });
  const { policy } = readAutonomyState(dataDir);
  const reference = antiReflexState(mine, policy);
  assert.equal(summary.humanDecided, mine.filter((d) => d.status === 'decided' && d.decidedBy?.kind === 'human-session').length);
  assert.equal(policy.dailyGestureLimit - Math.min(policy.dailyGestureLimit, summary.gesturesToday), reference.gesturesLeft);
  assert.equal(summary.streaks.question, recommendationStreak(mine, 'question'));
  assert.equal(summary.streaks.plan_approval, recommendationStreak(mine, 'plan_approval'));
  const expectedRejected = mine.filter((d) => d.kind === 'plan_approval' && d.optionId === 'reject' && planTodoIds.includes(d.subject.todoId))
    .map((d) => `${d.subject.todoId}|${d.subject.planRevision}`).sort();
  assert.deepEqual(summary.rejectedPlans.map(([t, r]) => `${t}|${r}`).sort(), expectedRejected);
  // The projection scan is one index range over the decided rows of this workspace only.
  const scans = first.sql.filter(readsDocs);
  assert.equal(scans.length, 1);
  assert.ok(plan(scans[0]).some((d) => /USING INDEX decisions_by_workspace \(workspace_key=\? AND status=\?\)/.test(d)));

  // Hot path: a second summary reads no card rows at all.
  const second = recordingCtx();
  const again = queries['decisions.summary'](second.ctx, { workspaceFolder: workspace, day: today, since: {}, planTodoIds });
  assert.equal(again.source, 'cache');
  assert.deepEqual(second.sql.filter(readsDocs), []);
  assert.equal(again.humanDecided, summary.humanDecided);
  const expectedUnsettled = mine.filter((d) => d.status === 'decided' && (d.continuation?.status === 'saved' || d.continuation?.status === 'applying')).length;
  assert.equal(summary.unsettledContinuations, expectedUnsettled);
  assert.equal(again.unsettledContinuations, expectedUnsettled);
});

test('decisions.list supports multi-status filtering in one query', () => {
  const target = docs.find((d) => d.id === 'open-3');
  const deciding = { ...target, status: 'deciding', revision: 2 };
  db.exec('BEGIN');
  db.prepare('UPDATE decisions SET status = ?, revision = ?, doc_json = ? WHERE id = ?').run('deciding', 2, JSON.stringify(deciding), target.id);
  db.prepare('UPDATE decision_meta SET revision = revision + 1 WHERE id = 1').run();
  db.exec('COMMIT');
  try {
    const { sql, ctx } = recordingCtx();
    const result = queries['decisions.list'](ctx, { workspaceFolder: workspace, statuses: ['pending', 'deciding'] });
    assert.equal(result.items.length, OPEN);
    assert.equal(result.items.filter((row) => row.status === 'deciding').length, 1);
    assert.equal(result.items.filter((row) => row.status === 'pending').length, OPEN - 1);
    assert.equal(sql.filter(readsDocs).length, 1);
  } finally {
    db.exec('BEGIN');
    db.prepare('UPDATE decisions SET status = ?, revision = ?, doc_json = ? WHERE id = ?').run('pending', 1, JSON.stringify(target), target.id);
    db.prepare('UPDATE decision_meta SET revision = revision + 1 WHERE id = 1').run();
    db.exec('COMMIT');
  }
});

test('decided cards by continuation status come from the projection and primary-key reads', () => {
  queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace });
  const { sql, ctx } = recordingCtx();
  const result = queries['decisions.list'](ctx, { workspaceFolder: workspace, status: 'decided', continuationStatuses: ['saved', 'applying'] });
  const expected = docs.filter((d) => d.workspaceFolder === workspace && d.continuation?.status === 'saved').map((d) => d.id);
  assert.deepEqual(result.items.map((d) => d.id), expected);
  const docReads = sql.filter(readsDocs);
  assert.ok(docReads.length > 0);
  for (const text of docReads) {
    assert.match(text, /WHERE id = \?/);
    assert.ok(plan(text).every((d) => /USING PRIMARY KEY|USING INDEX sqlite_autoindex/.test(d)), plan(text).join(' | '));
  }
});

test('continuation filter on the SQL path binds the status list as one parameter of any length', () => {
  // Far above SQLITE_MAX_VARIABLE_NUMBER: one `?` per element would throw "too many SQL variables".
  const many = [...Array.from({ length: 40000 }, (_, i) => `x-${i}`), 'saved'];
  const { sql, ctx } = recordingCtx();
  const withoutStatus = queries['decisions.list'](ctx, { workspaceFolder: workspace, continuationStatuses: many });
  const expected = docs.filter((d) => d.workspaceFolder === workspace && d.continuation?.status === 'saved').map((d) => d.id);
  assert.ok(expected.length > 0);
  assert.deepEqual(withoutStatus.items.map((d) => d.id), expected);
  assert.ok(sql.some((text) => /json_each\(\?\)/.test(text)));
  const pendingOnly = queries['decisions.list'](recordingCtx().ctx, { workspaceFolder: workspace, status: 'pending', continuationStatuses: many });
  assert.deepEqual(pendingOnly.items, []);
});

test('a write from another process invalidates the projection', () => {
  const before = queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace, day: today });
  const pending = docs.find((d) => d.id === 'open-0');
  const decided = { ...pending, status: 'decided', revision: 2, optionId: 'yes', decidedAt: `${today}T12:00:00.000Z`, decidedBy: { kind: 'human-session' }, decisionMeta: { gesture: true } };
  db.exec('BEGIN');
  db.prepare('UPDATE decisions SET status = ?, revision = ?, doc_json = ? WHERE id = ?').run('decided', 2, JSON.stringify(decided), decided.id);
  db.prepare('UPDATE decision_meta SET revision = revision + 1 WHERE id = 1').run();
  db.exec('COMMIT');
  const afterWrite = queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace, day: today });
  assert.equal(afterWrite.source, 'scan');
  assert.equal(afterWrite.humanDecided, before.humanDecided + 1);
  assert.equal(afterWrite.gesturesToday, before.gesturesToday + 1);
  // Restore the open card for the route test below.
  db.exec('BEGIN');
  db.prepare('UPDATE decisions SET status = ?, revision = ?, doc_json = ? WHERE id = ?').run('pending', 1, JSON.stringify(pending), pending.id);
  db.prepare('UPDATE decision_meta SET revision = revision + 1 WHERE id = 1').run();
  db.exec('COMMIT');
});

test('a rolled back write followed by exactly one foreign write does not resurrect the projection (revision ABA)', () => {
  const before = queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace, day: today });
  assert.equal(queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace, day: today }).source, 'cache');
  const pending = docs.find((d) => d.id === 'open-1');
  // Our command decides a card (patches the projection, bumps N -> N+1), then the transaction rolls back.
  const name = 'decisions.change';
  const payload = { id: pending.id, expectedRevision: 1, status: 'decided', details: { optionId: 'yes', decidedAt: `${today}T13:00:00.000Z`, decidedBy: { kind: 'human-session' }, decisionMeta: { gesture: true } } };
  const envelope = { receipt: { v: RECEIPT_ENVELOPE_VERSION, datasetGeneration: DECISIONS_DATASET_GENERATION, requestDigest: computeRequestDigest(name, payload) }, payload };
  db.exec('BEGIN IMMEDIATE');
  const reply = commands[name]({ db, prepare: (text) => db.prepare(text), commandId: 'aba-rolled-back-1', name }, envelope);
  assert.equal(reply.result.row.status, 'decided');
  db.exec('ROLLBACK');
  // Exactly one foreign write from another connection lands the store on the revision we had announced.
  const foreign = new DatabaseSync(path.join(decisionsStoreDir(dataDir), DECISIONS_STORE_FILE));
  try {
    foreign.exec('BEGIN IMMEDIATE');
    foreign.prepare('UPDATE decision_meta SET revision = revision + 1 WHERE id = 1').run();
    foreign.exec('COMMIT');
  } finally { foreign.close(); }
  const afterWrites = queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace, day: today });
  assert.equal(afterWrites.source, 'scan');
  assert.equal(afterWrites.humanDecided, before.humanDecided);
  assert.equal(afterWrites.gesturesToday, before.gesturesToday);
});

test('a handler that dies between the projection patch and the bump leaves no patched projection', () => {
  const before = queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace, day: today });
  const pending = docs.find((d) => d.id === 'open-2');
  const name = 'decisions.change';
  const payload = { id: pending.id, expectedRevision: 1, status: 'decided', details: { optionId: 'yes', decidedAt: `${today}T14:00:00.000Z`, decidedBy: { kind: 'human-session' }, decisionMeta: { gesture: true } } };
  const envelope = { receipt: { v: RECEIPT_ENVELOPE_VERSION, datasetGeneration: DECISIONS_DATASET_GENERATION, requestDigest: computeRequestDigest(name, payload) }, payload };
  // The revision bump fails after `writeDoc` patched the projection; the transaction rolls back.
  const prepare = (text) => {
    if (/UPDATE decision_meta SET revision/.test(text)) throw new Error('simulated bump failure');
    return db.prepare(text);
  };
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => commands[name]({ db, prepare, commandId: 'aba-died-1', name }, envelope), /simulated bump failure/);
  db.exec('ROLLBACK');
  const afterFailure = queries['decisions.summary'](recordingCtx().ctx, { workspaceFolder: workspace, day: today });
  assert.equal(afterFailure.source, 'scan');
  assert.equal(afterFailure.humanDecided, before.humanDecided);
});

test('GET /api/decisions lists only open cards with the same anti-reflex state as the full history', async () => {
  setPassword('decision-list-perf-password');
  const session = createSession();
  const app = express();
  app.use(express.json());
  app.use(requireAuth);
  registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => workspace, effectsReplayDelayMs: 60_000 });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/decisions?workspaceFolder=${encodeURIComponent(workspace)}`;
    const headers = { cookie: `cr_session=${encodeURIComponent(session)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) };
    const response = await fetch(url, { headers });
    const body = await response.json();
    assert.equal(response.status, 200);
    // The open cards plus, possibly, the autonomy metacard the long `question` streak proposes.
    assert.equal(body.items.filter((card) => card.kind === 'question').length, OPEN);
    assert.ok(body.items.every((card) => card.status === 'pending'));
    assert.ok(body.items.every((card) => card.kind === 'question' || card.kind === 'policy_upgrade'));
    const { policy } = readAutonomyState(dataDir);
    assert.deepEqual(body.autonomy, antiReflexState(docs.filter((d) => d.workspaceFolder === workspace), policy));
    assert.equal(path.isAbsolute(workspace), true);
    // A second request with unchanged store stays consistent (reusing same-revision summary).
    const response2 = await fetch(url, { headers });
    const body2 = await response2.json();
    assert.equal(response2.status, 200);
    assert.deepEqual(body2.autonomy, body.autonomy);
    assert.equal(body2.items.length, body.items.length);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
