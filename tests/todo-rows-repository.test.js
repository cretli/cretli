/**
 * Row-level SQLite TodoRepository over a real storage worker (docs/todo-scalable-architecture.md sections
 * 3.1-3.7): receipts (`unknown_commit` -> `resolveUnknown` -> `replayed`), transactional `todo_idempotency`,
 * CAS, FTS5 over title + preview + body, sparse `order_key` at 100 000 siblings, fenced bulk jobs (archive /
 * restore, reparent, staged cross-workspace move with k-way merge reads) and the "no whole document on the
 * main thread" property of the repository and the SQLite facade backend.
 */
import './helpers/isolated-data-dir.js';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createStorageWorkerHost } from '../lib/storage/worker-host.js';
import { createTodosStore } from '../lib/storage/todos-store.js';
import { importRows, SIBLING_RANK_MAX } from '../lib/storage/todos-rows.js';
import { WRITE_GATE_TEST_EXEMPTION } from '../lib/storage/maintenance-coordinator.js';
import { createSqliteTodoRepository } from '../lib/persist/todo-repository-sqlite.js';
import { budgetMs } from './helpers/time-budget.js';

const HANDLERS_PATH = fileURLToPath(new URL('./fixtures/storage-todos-handlers.js', import.meta.url));
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WS = 'ws-repo';
const WS2 = 'ws-target';

/** @type {string} */ let root;
/** @type {any[]} */ let hosts;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-todo-rows-')); hosts = []; });
afterEach(async () => {
  for (const host of hosts) await host.close({ timeoutMs: 1000 }).catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

let tick = 0;
const clock = () => new Date(Date.UTC(2026, 0, 1) + (tick += 1000)).toISOString();

async function start(dir = root) {
  const host = createStorageWorkerHost({
    dbDir: dir, handlersPath: HANDLERS_PATH, faultInjection: true, writeGate: WRITE_GATE_TEST_EXEMPTION, restartBackoffMs: { initial: 5, max: 20 },
  });
  hosts.push(host);
  await host.start();
  const store = createTodosStore({ host, datasetGeneration: 'gen-1' });
  return { host, store, repo: createSqliteTodoRepository({ store, now: clock }) };
}

/** @param {Promise<unknown>} p */
async function rejection(p) {
  try { await p; } catch (err) { return /** @type {any} */ (err); }
  return assert.fail('expected a rejection');
}

describe('receipts', () => {
  it('unknown_commit -> resolveUnknown -> replayed: true, applied exactly once; another payload is receipt_digest_mismatch', async () => {
    const { host, store, repo } = await start();
    await host.command('test.arm', { commandId: 'create-lost', mode: 'afterCommitExit' });
    const out = await repo.create(WS, { id: 'a', title: 'Lost ACK', status: 'ready' }, { commandId: 'create-lost' });
    assert.equal(out.replayed, true, 'the repository reconciled the unknown commit from the receipt');
    assert.equal(out.item.id, 'a');
    assert.equal((await repo.counts(WS)).counts.total.all, 1, 'applied exactly once');

    // Same commandId, same arguments through the raw facade: replayed; other arguments: digest mismatch.
    await host.command('test.arm', { commandId: 'raw-lost', mode: 'afterCommitExit' });
    const args = { commandId: 'raw-lost', ws: WS, item: { id: 'b', title: 'B' }, now: '2026-01-02T00:00:00.000Z' };
    const err = await rejection(store.rows.create(args));
    assert.equal(err.code, 'unknown_commit');
    const resolved = await store.rows.resolveUnknown({ ...args, operation: 'create' });
    assert.equal(resolved.outcome, 'committed');
    assert.equal((await store.rows.create(args)).replayed, true);
    const mismatch = await rejection(store.rows.create({ ...args, item: { id: 'b', title: 'Other' } }));
    assert.equal(mismatch.details.conflictKind, 'receipt_digest_mismatch');
    assert.equal((await repo.getRow(WS, 'b')).title, 'B');
    assert.deepEqual((await repo.verify(WS)).drift, []);
  });
});

describe('idempotency, CAS, ChangeSet', () => {
  it('todo_idempotency is written in the create transaction: replay returns the row, other args conflict, a refused create leaves no key', async () => {
    const { repo } = await start();
    const first = await repo.create(WS, { title: 'Once', idempotencyKey: 'k1' });
    const again = await repo.create(WS, { title: 'Once', idempotencyKey: 'k1' });
    assert.equal(again.idempotentReplay, true);
    assert.equal(again.item.id, first.item.id);
    assert.equal((await repo.counts(WS)).counts.total.all, 1);
    const other = await rejection(repo.create(WS, { title: 'Different', idempotencyKey: 'k1' }));
    assert.equal(other.kind, 'idempotency_mismatch');
    // A create refused inside the transaction (missing parent) rolls the mapping back with it.
    const refused = await rejection(repo.create(WS, { title: 'Child', parentId: 'missing', idempotencyKey: 'k2' }));
    assert.equal(refused.code, 'NOT_FOUND');
    const ok = await repo.create(WS, { title: 'Child', idempotencyKey: 'k2' });
    assert.equal(ok.idempotentReplay, false);
  });

  it('CAS on expectedUpdatedAt: a stale token changes nothing; review writes keep updatedAt and CAS on generation', async () => {
    const { repo } = await start();
    const parent = (await repo.create(WS, { title: 'P' })).item;
    const leaf = (await repo.create(WS, { title: 'L', parentId: parent.id, status: 'ready' })).item;
    const stale = await rejection(repo.patch(WS, leaf.id, { title: 'x', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' }));
    assert.equal(stale.code, 'CONFLICT');
    assert.equal(stale.kind, 'todo_cas');
    assert.equal((await repo.getRow(WS, leaf.id)).title, 'L');
    const done = await repo.patch(WS, leaf.id, { status: 'done', expectedUpdatedAt: leaf.updatedAt });
    assert.equal(done.changeSet.statusBefore, 'ready');
    assert.equal(done.changeSet.statusAfter, 'done');
    assert.deepEqual(done.changeSet.parentChanges.map((c) => [c.id, c.statusBefore, c.statusAfter]), [[parent.id, 'ready', 'done']]);
    const before = await repo.getRow(WS, leaf.id);
    const review = await repo.reviewWrite(WS, leaf.id, { review: { code: { state: 'passed' } }, expectedGeneration: 0, decisionKey: 'd1' });
    assert.equal(review.unchanged, false);
    assert.equal((await repo.getRow(WS, leaf.id)).updatedAt, before.updatedAt, 'review writes preserve updatedAt');
    assert.equal((await repo.reviewWrite(WS, leaf.id, { review: { code: { state: 'passed' } }, decisionKey: 'd1' })).unchanged, true);
    const staleReview = await rejection(repo.reviewWrite(WS, leaf.id, { review: { code: { state: 'failed' } }, expectedGeneration: 0, decisionKey: 'd2' }));
    assert.equal(staleReview.kind, 'todo_review_generation');
    assert.equal((await repo.getDetail(WS, parent.id)).reviewAggregate.code.passed, 1);
    assert.deepEqual((await repo.counts(WS)).counts.review_code, { none: 1, passed: 1 });
  });
});

describe('FTS5 search', () => {
  it('matches title, preview and body (beyond the preview), excludes archived rows by default and treats input as text', async () => {
    const { repo } = await start();
    await repo.create(WS, { id: 't1', title: 'Zażółć migration plan', status: 'done' });
    await repo.create(WS, { id: 't2', title: 'Other', body: `${'x '.repeat(300)}needle-in-the-body tail` });
    await repo.create(WS, { id: 't3', title: 'Third', body: 'preview words here' });
    const ids = async (q, opts) => (await repo.search(WS, q, opts)).items.map((r) => r.id).sort();
    assert.deepEqual(await ids('zazolc'), [], 'ł is not decomposed by unicode61; exact match below');
    assert.deepEqual(await ids('Zażółć'), ['t1']);
    assert.deepEqual(await ids('migr'), ['t1'], 'prefix match');
    assert.deepEqual(await ids('needle'), ['t2'], 'body text past the 400-char preview is searchable');
    assert.deepEqual(await ids('preview words'), ['t3']);
    assert.deepEqual(await ids('" OR * NEAR('), [], 'operators in user input are quoted, not executed');
    await repo.archive(WS, 't1');
    assert.deepEqual(await ids('migration'), []);
    assert.deepEqual(await ids('migration', { archived: true }), ['t1']);
    await repo.patch(WS, 't3', { body: 'replaced text' });
    assert.deepEqual(await ids('preview'), [], 'an edited body leaves the index');
    assert.deepEqual(await ids('replaced'), ['t3']);
    await repo.delete(WS, 't2');
    assert.deepEqual(await ids('needle'), []);
  });
});

it('front and end inserts preserve the order of archived siblings after restore', async () => {
  const { repo } = await start();
  for (const id of ['left', 'middle', 'right']) await repo.create(WS, { id, title: id, status: 'done' });
  await repo.archive(WS, 'left');
  await repo.archive(WS, 'right');
  await repo.create(WS, { id: 'first', title: 'First', position: { first: true } });
  await repo.create(WS, { id: 'last', title: 'Last' });
  await repo.restore(WS, 'left');
  await repo.restore(WS, 'right');
  const list = await repo.listChildren(WS, '', { limit: 10 });
  assert.deepEqual(list.items.map((row) => row.id), ['first', 'left', 'middle', 'right', 'last']);
});

describe('order_key at 100 000 siblings', () => {
  /** Build a store with a 100 000-child parent and a 100 000-root workspace offline (importer path), then start the worker. */
  async function seedWide() {
    const dir = fs.mkdtempSync(path.join(root, 'wide-'));
    const first = await start(dir);
    await first.host.close({ timeoutMs: 2000 });
    const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.sqlite')));
    const db = new DatabaseSync(file);
    const ctx = { prepare: (sql) => db.prepare(sql), db };
    db.exec('BEGIN IMMEDIATE');
    const children = [{ id: 'wide', title: 'Wide parent', status: 'ready' }];
    for (let i = 0; i < 100_000; i += 1) children.push({ id: `c${String(i).padStart(6, '0')}`, title: `Child ${i}`, status: 'ready', parentId: 'wide', siblingIndex: i });
    children.push({ id: 'small', title: 'Small parent', status: 'idea' }, { id: 's0', title: 'S0', parentId: 'small', siblingIndex: 0, status: 'idea' });
    importRows(ctx, WS, children, '2026-01-01T00:00:00.000Z');
    const roots = [];
    for (let i = 0; i < 100_000; i += 1) roots.push({ id: `r${String(i).padStart(6, '0')}`, title: `Root ${i}`, status: 'idea', siblingIndex: i });
    importRows(ctx, WS2, roots, '2026-01-01T00:00:00.000Z');
    db.exec('COMMIT');
    db.close();
    return start(dir);
  }

  const timed = async (fn) => { const t0 = process.hrtime.bigint(); const out = await fn(); return { out, ms: Number(process.hrtime.bigint() - t0) / 1e6 }; };
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

  it('insert at the front and delete in the middle stay within the ACK limit; detail of a >10 000 group is approximate', { timeout: 300_000 }, async () => {
    const { repo } = await seedWide();
    const samples = { insertFront: [], deleteMiddle: [], rootFront: [], rootDelete: [] };
    for (let i = 0; i < 7; i += 1) {
      samples.insertFront.push((await timed(() => repo.create(WS, { id: `front-${i}`, title: 'Front', parentId: 'wide', position: { first: true } }))).ms);
      samples.deleteMiddle.push((await timed(() => repo.delete(WS, `c${String(50_000 + i).padStart(6, '0')}`))).ms);
      samples.rootFront.push((await timed(() => repo.create(WS2, { id: `rfront-${i}`, title: 'Root front', position: { first: true } }))).ms);
      samples.rootDelete.push((await timed(() => repo.delete(WS2, `r${String(50_000 + i).padStart(6, '0')}`))).ms);
    }
    const report = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, { median: +median(v).toFixed(2), max: +Math.max(...v).toFixed(2) }]));
    console.log(`order_key ACK at 100k siblings (ms): ${JSON.stringify(report)}`);
    // Gate (section 5): patch/create ACK p99 50 ms. Median against the gate, max with headroom for CI jitter.
    for (const [k, v] of Object.entries(report)) {
      assert.ok(v.median <= budgetMs(50), `${k} median ${v.median} ms`);
      assert.ok(v.max <= budgetMs(250), `${k} max ${v.max} ms`);
    }
    const first = (await repo.listChildren(WS, 'wide', { limit: 3 })).items.map((r) => r.id);
    assert.deepEqual(first, ['front-6', 'front-5', 'front-4'], 'front inserts sort first');
    const wide = await repo.getDetail(WS, 'c000010');
    assert.equal(wide.item.siblingIndex, null);
    assert.equal(wide.approximate, true);
    const rootDetail = await repo.getDetail(WS2, 'r000001');
    assert.equal(rootDetail.item.siblingIndex, null, 'a 100 000-root group is approximate too');
    const small = await repo.getDetail(WS, 's0');
    assert.equal(small.item.siblingIndex, 0);
    assert.equal(small.approximate, false);
    assert.ok(100_000 > SIBLING_RANK_MAX);
    // Status flip under the wide sequential parent: O(depth), parent roll-up follows.
    const flip = await timed(() => repo.patch(WS, 'c000000', { status: 'doing' }));
    assert.deepEqual(flip.out.changeSet.parentChanges.map((c) => c.statusAfter), ['doing']);
    assert.ok(flip.ms <= budgetMs(250), `status flip ${flip.ms} ms`);
    const ready = await repo.readyLeaves(WS, { limit: 5 });
    assert.deepEqual(ready.items, [], 'later siblings of a sequential parent wait for the open first child');
  });
});

describe('fenced bulk jobs', () => {
  /** A done subtree `arc` (root + 5 children) and an open sequential tree `seq` with ready leaves. */
  async function seedTree(repo, ws = WS) {
    await repo.create(ws, { id: 'arc', title: 'Archive me', status: 'done' });
    for (let i = 0; i < 5; i += 1) await repo.create(ws, { id: `arc-${i}`, title: `Arc ${i}`, parentId: 'arc', status: 'done' });
    await repo.create(ws, { id: 'seq', title: 'Sequential', status: 'ready' });
    await repo.create(ws, { id: 'seq-a', title: 'A', parentId: 'seq', status: 'ready' });
    await repo.create(ws, { id: 'seq-b', title: 'B', parentId: 'seq', status: 'ready' });
  }

  it('archive/restore of a subtree as a chunked job: fenced writers and claims get 409 todo_in_bulk_job, roll-ups stay valid', async () => {
    const { repo } = await start();
    await seedTree(repo);
    await repo.create(WS, { id: 'arc-ready', title: 'Ready leaf under fence', parentId: 'arc-0', status: 'done' });
    const started = await repo.archive(WS, 'arc', { forceJob: true });
    assert.equal(started.inline, false);
    const jobId = started.job.jobId;
    const fenced = await rejection(repo.patch(WS, 'arc-1', { title: 'x' }));
    assert.equal(fenced.code, 'TODO_IN_BULK_JOB');
    assert.equal(fenced.retryable, true);
    const claim = await rejection(repo.watcherCommand(WS, 'arc-ready', { set: { status: 'doing', claimedByChatId: 'chat' }, claim: true }));
    assert.equal(claim.code, 'TODO_IN_BULK_JOB', 'a claim under the fenced subtree is rejected');
    // Outside the subtree writers proceed while the job runs.
    await repo.patch(WS, 'seq', { title: 'Sequential (edited)' });
    const step = await repo.jobStep(jobId, { limit: 3 });
    assert.equal(step.done, false);
    assert.ok((await repo.counts(WS)).counts.archived.all >= 3, 'each chunk commits on its own');
    assert.deepEqual((await repo.verify(WS)).drift, []);
    const finished = await repo.runJob(jobId, { limit: 3 });
    assert.equal(finished.done, true);
    assert.equal((await repo.job(jobId)).state, 'done');
    assert.equal((await repo.counts(WS)).counts.archived.all, 7);
    assert.deepEqual((await repo.listPage(WS, { filter: { archived: true } })).items.map((r) => r.id).sort(), ['arc', 'arc-0', 'arc-1', 'arc-2', 'arc-3', 'arc-4', 'arc-ready']);
    assert.equal((await repo.patch(WS, 'seq-a', { title: 'free again' })).noop, false);
    const restore = await repo.restore(WS, 'arc', { forceJob: true });
    await repo.runJob(restore.job.jobId, { limit: 2 });
    assert.equal((await repo.counts(WS)).counts.archived, undefined);
    assert.deepEqual((await repo.verify(WS)).drift, []);
  });

  it('a claim is re-validated inside the transaction: a blocked leaf is refused, a ready one is claimed', async () => {
    const { repo } = await start();
    await seedTree(repo);
    const blocked = await rejection(repo.watcherCommand(WS, 'seq-b', { set: { status: 'doing', claimedByChatId: 'c' }, claim: true }));
    assert.equal(blocked.kind, 'todo_not_ready');
    const ok = await repo.watcherCommand(WS, 'seq-a', { set: { status: 'doing', claimedByChatId: 'c' }, claim: true });
    assert.equal(ok.item.status, 'doing');
  });

  it('reparent through the job protocol is fenced and O(depth)', async () => {
    const { repo } = await start();
    await seedTree(repo);
    const job = await repo.reparentJob(WS, 'seq', { parentId: 'arc' });
    assert.equal((await rejection(repo.patch(WS, 'seq-a', { title: 'x' }))).code, 'TODO_IN_BULK_JOB');
    const done = await repo.jobStep(job.job.jobId);
    assert.equal(done.done, true);
    assert.equal((await repo.getRow(WS, 'seq')).parentId, 'arc');
    assert.equal((await repo.getRow(WS, 'arc')).status, 'doing', 'the new parent rolls up');
    assert.deepEqual((await repo.verify(WS)).drift, []);
  });

  it('staged cross-workspace move: invisible in the target until publish, k-way merged reads during cleanup, consistent after', async () => {
    const { repo } = await start();
    await repo.create(WS, { id: 'mv', title: 'Moving root', status: 'ready' });
    for (let i = 0; i < 6; i += 1) await repo.create(WS, { id: `mv-${i}`, title: `Moving ${i}`, parentId: 'mv', status: 'ready' });
    await repo.create(WS2, { id: 'host', title: 'Target parent', status: 'ready' });
    await repo.create(WS2, { id: 'host-a', title: 'Existing A', parentId: 'host', status: 'ready' });
    await repo.create(WS2, { id: 'host-z', title: 'Existing Z', parentId: 'host', status: 'ready' });
    const started = await repo.moveWorkspace(WS, WS2, 'mv', { targetParentId: 'host', forceJob: true });
    const jobId = started.job.jobId;
    // Staging chunk: copies exist with staged_job_id but nothing is visible in the target yet.
    await repo.jobStep(jobId, { limit: 4 });
    assert.equal(await repo.getRow(WS2, 'mv-1'), null, 'non-root staged copy invisible before publish');
    assert.equal((await repo.getRow(WS, 'mv-1')).title, 'Moving 1', 'source still visible before publish');
    assert.equal((await rejection(repo.patch(WS, 'mv-2', { title: 'x' }))).code, 'TODO_IN_BULK_JOB', 'the source is fenced first');
    let state = await repo.jobStep(jobId, { limit: 10 });
    assert.equal(state.job.state, 'staged');
    assert.deepEqual((await repo.listChildren(WS2, 'host')).items.map((r) => r.id), ['host-a', 'host-z']);
    state = await repo.jobStep(jobId);
    assert.equal(state.job.state, 'published');
    // Published, cleanup pending: target reads merge the normal range with the published staged range.
    assert.equal(await repo.getRow(WS, 'mv-3'), null, 'every source row is hidden once published');
    assert.equal((await repo.getRow(WS2, 'mv-3')).title, 'Moving 3');
    assert.deepEqual((await repo.listChildren(WS2, 'host')).items.map((r) => r.id), ['host-a', 'host-z', 'mv']);
    const page = await repo.listChildren(WS2, 'mv', { limit: 4 });
    const rest = await repo.listChildren(WS2, 'mv', { cursor: page.nextCursor, limit: 4 });
    assert.deepEqual([...page.items, ...rest.items].map((r) => r.id), ['mv-0', 'mv-1', 'mv-2', 'mv-3', 'mv-4', 'mv-5']);
    // Sequential rule across ranges: the open siblings in the normal range block the published subtree...
    const readyIds = async () => (await repo.readyLeaves(WS2, { limit: 50 })).items.map((r) => r.id);
    assert.deepEqual(await readyIds(), ['host-a']);
    await repo.patch(WS2, 'host-a', { status: 'done' });
    await repo.patch(WS2, 'host-z', { status: 'done' });
    // ...and once they close, readyLeaves reads the published staged range.
    assert.deepEqual(await readyIds(), ['mv-0']);
    assert.equal((await repo.counts(WS2)).counts.total.all, 10);
    assert.equal((await repo.getRow(WS2, 'host')).status, 'doing', 'the target parent rolled up at publication');
    assert.equal((await repo.counts(WS)).counts.total, undefined);
    await repo.runJob(jobId, { limit: 3 });
    assert.equal((await repo.job(jobId)).state, 'done');
    assert.equal((await repo.getRow(WS2, 'mv')).frozenByJob, undefined, 'the target root is unfenced after cleanup');
    assert.deepEqual((await repo.verify(WS)).drift, []);
    assert.deepEqual((await repo.verify(WS2)).drift, []);
    assert.equal((await repo.getRow(WS2, 'host')).status, 'doing');
  });

  it('a small cross-workspace move is one transaction (inline)', async () => {
    const { repo } = await start();
    await repo.create(WS, { id: 'm', title: 'M', status: 'ready' });
    await repo.create(WS, { id: 'm-1', title: 'M1', parentId: 'm', status: 'done' });
    const out = await repo.moveWorkspace(WS, WS2, 'm');
    assert.equal(out.inline, true);
    assert.deepEqual(out.movedIds, ['m', 'm-1']);
    assert.equal(await repo.getRow(WS, 'm-1'), null);
    assert.equal((await repo.getRow(WS2, 'm-1')).parentId, 'm');
    assert.deepEqual((await repo.verify(WS2)).drift, []);
  });
});

describe('no whole-document work on the main thread', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
  for (const rel of ['lib/persist/todo-repository-sqlite.js', 'lib/persist/todos-backend-sqlite.js']) {
    it(`${rel} has no document-API call and no overlay`, () => {
      const source = read(rel);
      for (const re of [/\blistTodos\(/, /\bloadTodosData\b/, /\bexportSnapshot\b/, /\bjsonTodosPayload\b/, /exportDocument/, /exportPage/, /overlay[A-Z]/, /writeFileSync/]) {
        assert.equal(re.test(source), false, `${rel} matches ${re}`);
      }
    });
  }

  it('repository operations never request a whole-document worker read', async () => {
    const { host } = await start();
    const names = [];
    // The host is frozen: copy its own members and wrap `query`.
    const spy = { ...host, query: (name, args, opts) => { names.push(name); return host.query(name, args, opts); } };
    const repo = createSqliteTodoRepository({ store: createTodosStore({ host: spy, datasetGeneration: 'gen-1' }), now: clock });
    const p = (await repo.create(WS, { title: 'P' })).item;
    await repo.create(WS, { title: 'C', parentId: p.id, status: 'ready' });
    await repo.getDetail(WS, p.id);
    await repo.listPage(WS);
    await repo.listChildren(WS, p.id);
    await repo.counts(WS);
    await repo.search(WS, 'P');
    await repo.readyLeaves(WS);
    for await (const chunk of repo.iterateSubtree(WS, p.id, { limit: 1 })) assert.ok(chunk.items.length <= 1);
    assert.ok(names.length > 0);
    assert.deepEqual(names.filter((n) => !n.startsWith('todos.rows.')), [], 'only bounded row queries');
  });
});

after(() => {});
