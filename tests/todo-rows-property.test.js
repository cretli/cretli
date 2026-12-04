/**
 * Property tests of the row-level todo engine (lib/storage/todos-rows.js) against the in-memory reference
 * implementation (lib/todo-tree.js and friends), docs/todo-scalable-architecture.md sections 3.3 and 5
 * ("roll-up equivalence: stored vs todo-tree.js over randomized trees/ops (incl. archive/restore of
 * partial trees): 0 differences").
 *
 * Random operation sequences (create at a random position, patch status/plan/blocked/nonBlocking/runMode/
 * scope/review/integration, reparent, reorder, delete, archive and restore of done subtrees) are applied
 * to both models. After every step the test compares, for every row: the stored status (5-state parent
 * roll-up), sibling order, the ready-leaf set (`listReadyTodoLeaves`), the review aggregate
 * (`aggregateTodoReviewStates`) and the integration read model (`attachTodoIntegrationReadModels`), and
 * asserts the drift verifier reports nothing.
 */
import './helpers/isolated-data-dir.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { applyMigrations } from '../lib/storage/migrations.js';
import { importRows, rowCommandHandlers as C, rowQueryHandlers as Q } from '../lib/storage/todos-rows.js';
import { listReadyTodoLeaves, renumberTodoSiblings, synchronizeTodoParentStatuses, collectTodoSubtreeIds } from '../lib/todo-tree.js';
import { aggregateTodoReviewStates } from '../lib/todo-review-state.js';
import { attachTodoIntegrationReadModels } from '../lib/todo-integration-read.js';
import { fingerprintTodoMaterial } from '../lib/todo-integration-proof.js';
import { FEEDBACK_ROOT_MARKER } from '../lib/feedback-marker.js';

const WS = 'ws-prop';
const STATUSES = ['idea', 'ready', 'doing', 'done', 'deferred'];
const REVIEW = ['none', 'pending', 'passed', 'failed', 'manual', 'stale', 'bogus'];
const SCOPES = ['lib/a.js', 'lib/b.js', 'lib/*.js', 'docs/x.md', null, null];

/** @param {number} seed */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (arr) => arr[Math.floor(next() * arr.length)], chance: (p) => next() < p };
}

function openDb() {
  const db = new DatabaseSync(':memory:');
  applyMigrations(db);
  const ctx = { prepare: (sql) => db.prepare(sql), db };
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  return { db, ctx, tx };
}

/** Random node-local fields of one item; `integration` is filled after the material is known. */
function randomFields(r, id) {
  const f = {};
  if (r.chance(0.35)) f.plan = { markdown: `plan of ${id}`, ...(r.chance(0.5) ? { approvedAt: '2026-01-01T00:00:00.000Z' } : {}) };
  if (r.chance(0.08)) f.blockedReason = 'waiting';
  if (r.chance(0.15)) f.nonBlocking = true;
  if (r.chance(0.3)) f.runMode = 'parallel';
  const scope = r.pick(SCOPES);
  f.body = scope ? `Work.\n\n## Leaf scope\n- \`${scope}\`\n` : `Body of ${id} ${r.pick(['alpha', 'beta', 'gamma'])}`;
  if (r.chance(0.5)) {
    f.review = { code: { state: r.pick(REVIEW), ...(r.chance(0.1) ? { truncated: true } : {}) }, ...(r.chance(0.5) ? { plan: { state: r.pick(REVIEW) } } : {}) };
  }
  if (r.chance(0.15)) f.feedbackOrigin = { kind: 'report', reportId: id };
  return f;
}

/** Integration record variants over the final material of `item`. */
function withIntegration(r, item) {
  const kind = r.int(7);
  if (kind === 0) { delete item.integration; return item; }
  if (kind === 1) item.integration = { state: 'ready' };
  else if (kind === 2) item.integration = { state: 'rejected' };
  else if (kind === 3) item.integration = { state: 'unconfirmed', reason: 'integration_conflict: x' };
  else if (kind === 4) item.integration = { changeScope: 'none', noCodeMaterialFingerprint: fingerprintTodoMaterial(item), state: 'unconfirmed' };
  else {
    item.integration = {
      state: 'integrated', materialRevision: 'm',
      evidence: {
        targetBranch: r.pick(['main', 'main', 'dev']), targetCommit: 'c', sourceCommit: 's', materialRevision: 'm', source: 'manual',
        confirmedAt: 't', changeRef: 'r', todoMaterialFingerprint: fingerprintTodoMaterial(item), branchVerified: true, changeAttested: true,
      },
    };
  }
  return item;
}

/** Reference model: plain items array normalized exactly like the legacy save path. */
function normalize(items) {
  renumberTodoSiblings(items);
  synchronizeTodoParentStatuses(items);
}

function depthOf(items, id) {
  const byId = new Map(items.map((i) => [i.id, i]));
  let d = 0;
  for (let cur = byId.get(id); cur; cur = cur.parentId ? byId.get(cur.parentId) : null) d += 1;
  return d;
}

function heightOf(items, id) {
  const kids = items.filter((i) => i.parentId === id);
  return 1 + (kids.length ? Math.max(...kids.map((k) => heightOf(items, k.id))) : 0);
}

const groupOf = (items, parentId) => items.filter((i) => (i.parentId || '') === parentId).sort((a, b) => a.siblingIndex - b.siblingIndex);

/** Compare everything the acceptance criteria name. */
function compare(env, items, archived, label) {
  const { ctx, tx } = env;
  const rows = tx(() => ctx.prepare('SELECT id, status, parent_id FROM todo WHERE ws = ?').all(WS));
  assert.equal(rows.length, items.length, `${label}: row count`);
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const row of rows) assert.equal(row.status, byId.get(row.id)?.status, `${label}: status of ${row.id}`);
  // Sibling order: order_key order == legacy siblingIndex order, per group.
  for (const parentId of new Set(['', ...items.map((i) => i.id)])) {
    const expected = groupOf(items, parentId).map((i) => i.id);
    if (!expected.length) continue;
    const got = tx(() => ctx.prepare('SELECT id FROM todo WHERE ws = ? AND parent_id = ? ORDER BY order_key, id').all(WS, parentId)).map((r) => r.id);
    assert.deepEqual(got, expected, `${label}: order under '${parentId}'`);
  }
  // Ready leaves (page through the bounded query).
  const ready = [];
  let cursor = null;
  do {
    const page = tx(() => Q.readyLeaves(ctx, { ws: WS, limit: 7, cursor }));
    ready.push(...page.items.map((i) => i.id));
    cursor = page.nextCursor;
  } while (cursor);
  const expectedReady = listReadyTodoLeaves(items).map((i) => i.id).sort();
  assert.deepEqual([...new Set(ready)].sort(), expectedReady, `${label}: ready leaves`);
  // Aggregates.
  const integration = new Map(attachTodoIntegrationReadModels(items).map((i) => [i.id, i.integrationSummary]));
  for (const item of items) {
    const detail = tx(() => Q.detail(ctx, { ws: WS, id: item.id }));
    const children = items.filter((i) => i.parentId === item.id);
    if (children.length) {
      const agg = aggregateTodoReviewStates(children);
      assert.deepEqual(detail.reviewAggregate.code, agg.code, `${label}: review code aggregate of ${item.id}`);
      assert.deepEqual(detail.reviewAggregate.plan, agg.plan, `${label}: review plan aggregate of ${item.id}`);
      assert.equal(detail.reviewAggregate.truncated, agg.truncated, `${label}: review truncated of ${item.id}`);
    } else assert.equal(detail.reviewAggregate, null);
    const want = integration.get(item.id);
    assert.equal(detail.integration.state, want.state, `${label}: integration state of ${item.id}`);
    assert.equal(detail.integration.detail, want.detail, `${label}: integration detail of ${item.id}`);
    if (children.length) {
      assert.deepEqual(detail.integration.aggregate, want.aggregate, `${label}: integration aggregate of ${item.id}`);
      assert.equal(detail.integration.targetBranch, want.targetBranch, `${label}: integration target of ${item.id}`);
    }
    assert.equal(detail.item.siblingIndex, item.siblingIndex, `${label}: dense siblingIndex of ${item.id}`);
    assert.equal(detail.item.archivedAt !== undefined, archived.has(item.id), `${label}: archived flag of ${item.id}`);
  }
  const verify = tx(() => Q.verify(ctx, { ws: WS }));
  assert.deepEqual(verify.drift, [], `${label}: verifier drift`);
}

/**
 * @param {number} seed
 * @param {number} steps
 */
function runSequence(seed, steps) {
  const r = rng(seed);
  const env = openDb();
  const { ctx, tx } = env;
  /** @type {Record<string, any>[]} */
  const items = [];
  const archived = new Set();
  let clock = 0;
  let nextId = 0;
  const now = () => `2026-02-01T00:${String(Math.floor(clock / 60)).padStart(2, '0')}:${String(clock++ % 60).padStart(2, '0')}.000Z`;
  const live = () => items.filter((i) => !archived.has(i.id));
  const ops = { create: 0, patch: 0, move: 0, reorder: 0, delete: 0, archive: 0, restore: 0 };
  for (let step = 0; step < steps; step += 1) {
    const roll = r.next();
    const label = `seed ${seed} step ${step}`;
    if (items.length < 4 || roll < 0.32) {
      const parents = live().filter((i) => depthOf(items, i.id) < 6);
      const parent = parents.length && r.chance(0.75) ? r.pick(parents) : null;
      const id = `t${String(nextId++).padStart(3, '0')}`;
      const at = now();
      const fields = randomFields(r, id);
      const item = withIntegration(r, { id, title: `Title ${id}`, status: r.pick(STATUSES), ...fields, createdAt: at, updatedAt: at, ...(parent ? { parentId: parent.id } : {}) });
      if (!parent && r.chance(0.2)) item.body = `${FEEDBACK_ROOT_MARKER}\nreports`;
      if (r.chance(0.08) && items.length) item.sourceTodoId = r.pick(items).id;
      const group = groupOf(items, parent ? parent.id : '');
      const index = r.chance(0.5) ? group.length : r.int(group.length + 1);
      tx(() => C.create(ctx, { ws: WS, item, now: at, position: { index } }));
      for (const sib of group) if (sib.siblingIndex >= index) sib.siblingIndex += 1;
      items.push({ ...item, siblingIndex: index });
      normalize(items);
      ops.create += 1;
    } else if (roll < 0.62) {
      const target = r.pick(live());
      const at = now();
      const set = {};
      const unset = [];
      const kind = r.int(8);
      if (kind <= 2) set.status = r.pick(STATUSES);
      else if (kind === 3) { if (target.plan && r.chance(0.5)) set.plan = { ...target.plan, approvedAt: target.plan.approvedAt ? undefined : 'x' }; else set.plan = { markdown: 'p' }; }
      else if (kind === 4) { if (target.blockedReason) unset.push('blockedReason'); else set.blockedReason = 'blocked'; }
      else if (kind === 5) set.nonBlocking = !target.nonBlocking;
      else if (kind === 6) set.runMode = target.runMode === 'parallel' ? 'sequential' : 'parallel';
      else {
        Object.assign(set, randomFields(r, target.id));
        const probe = withIntegration(r, { ...target, ...set });
        if (probe.integration) set.integration = probe.integration; else unset.push('integration');
      }
      if (set.plan) set.plan = JSON.parse(JSON.stringify(set.plan));
      tx(() => C.patch(ctx, { ws: WS, id: target.id, now: at, set, unset }));
      const before = JSON.stringify(target);
      Object.assign(target, set);
      for (const k of unset) delete target[k];
      if (JSON.stringify(target) !== before) target.updatedAt = at;
      normalize(items);
      ops.patch += 1;
    } else if (roll < 0.74) {
      const node = r.pick(live());
      const sub = new Set(collectTodoSubtreeIds(items, node.id));
      const height = heightOf(items, node.id);
      const candidates = live().filter((i) => !sub.has(i.id) && depthOf(items, i.id) + height <= 6);
      const toRoot = !candidates.length || r.chance(0.25);
      const parentId = toRoot ? '' : r.pick(candidates).id;
      if (parentId === (node.parentId || '')) {
        // Reorder inside the group.
        const group = groupOf(items, parentId).filter((i) => i.id !== node.id);
        const index = r.int(group.length + 1);
        tx(() => C.patch(ctx, { ws: WS, id: node.id, now: now(), set: {}, position: { index } }));
        group.splice(index, 0, node);
        group.forEach((g, i) => { g.siblingIndex = i; });
        ops.reorder += 1;
      } else {
        const at = now();
        tx(() => C.move(ctx, { ws: WS, id: node.id, now: at, parentId }));
        node.siblingIndex = groupOf(items, parentId).length + 1000;
        if (parentId) node.parentId = parentId; else node.parentId = '';
        normalize(items);
        ops.move += 1;
      }
    } else if (roll < 0.8) {
      const node = r.pick(live());
      tx(() => C.delete(ctx, { ws: WS, id: node.id, now: now() }));
      const gone = new Set(collectTodoSubtreeIds(items, node.id));
      for (let i = items.length - 1; i >= 0; i -= 1) if (gone.has(items[i].id)) items.splice(i, 1);
      for (const id of gone) archived.delete(id);
      normalize(items);
      ops.delete += 1;
    } else if (roll < 0.92) {
      const done = live().filter((i) => i.status === 'done' && (!i.parentId || !archived.has(i.parentId)));
      if (!done.length) continue;
      const node = r.pick(done);
      tx(() => C.archive(ctx, { ws: WS, id: node.id, now: now(), jobId: `job-${step}` }));
      for (const id of collectTodoSubtreeIds(items, node.id)) archived.add(id);
      ops.archive += 1;
    } else {
      const roots = items.filter((i) => archived.has(i.id) && (!i.parentId || !archived.has(i.parentId)));
      if (!roots.length) continue;
      const node = r.pick(roots);
      tx(() => C.restore(ctx, { ws: WS, id: node.id, now: now(), jobId: `job-r-${step}` }));
      for (const id of collectTodoSubtreeIds(items, node.id)) archived.delete(id);
      ops.restore += 1;
    }
    compare(env, items, archived, label);
  }
  env.db.close();
  return ops;
}

describe('row engine vs lib/todo-tree.js (property)', () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`seed ${seed}: 0 differences in roll-up, readyLeaves, review and integration aggregates`, () => {
      const ops = runSequence(seed, 160);
      assert.ok(ops.create > 10 && ops.patch > 10, JSON.stringify(ops));
    });
  }

  it('the sequences exercise moves, deletes and partial archive/restore', () => {
    const total = { create: 0, patch: 0, move: 0, reorder: 0, delete: 0, archive: 0, restore: 0 };
    for (const seed of [11, 12, 13]) for (const [k, v] of Object.entries(runSequence(seed, 160))) total[k] += v;
    for (const k of Object.keys(total)) assert.ok(total[k] > 0, `${k} never ran: ${JSON.stringify(total)}`);
  });
});

describe('fixed fixtures (import path)', () => {
  /** Import `items`, then compare statuses-as-imported, ready leaves and the verifier. */
  function check(items) {
    const env = openDb();
    env.tx(() => importRows(env.ctx, WS, items, '2026-03-01T00:00:00.000Z'));
    const ready = env.tx(() => Q.readyLeaves(env.ctx, { ws: WS, limit: 200 })).items.map((i) => i.id).sort();
    assert.deepEqual(ready, listReadyTodoLeaves(items).map((i) => i.id).sort());
    assert.deepEqual(env.tx(() => Q.verify(env.ctx, { ws: WS })).drift, []);
    env.db.close();
    return ready;
  }

  it('feedback roots: approval must sit on the feedback-derived node itself; report siblings never wait', () => {
    const items = [
      { id: 'fb', title: 'Reports', body: `${FEEDBACK_ROOT_MARKER}\n`, status: 'ready', siblingIndex: 0, plan: { markdown: 'r', approvedAt: 'x' } },
      { id: 'rep1', title: 'Report 1', parentId: 'fb', status: 'ready', siblingIndex: 0, plan: { markdown: 'p' } },
      { id: 'leaf1', title: 'L1', parentId: 'rep1', status: 'ready', siblingIndex: 0 },
      { id: 'rep2', title: 'Report 2', parentId: 'fb', status: 'ready', siblingIndex: 1 },
      { id: 'other', title: 'Other root', status: 'ready', siblingIndex: 1, plan: { markdown: 'o', approvedAt: 'x' } },
      { id: 'child', title: 'Child', parentId: 'other', status: 'ready', siblingIndex: 0, plan: { markdown: 'c' } },
      { id: 'leaf2', title: 'L2', parentId: 'child', status: 'ready', siblingIndex: 0 },
    ];
    synchronizeTodoParentStatuses(items);
    const ready = check(items);
    assert.ok(!ready.includes('leaf1'), 'under a feedback root the ancestor approval does not open rep1');
    assert.ok(ready.includes('rep2'), 'reports under the feedback root do not wait for each other');
    assert.ok(ready.includes('leaf2'), 'outside feedback trees an ancestor approval opens the gate');
  });

  it('a source chain into a feedback report makes the derived todo need its own approval', () => {
    const items = [
      { id: 'rep', title: 'Report', status: 'done', siblingIndex: 0, feedbackOrigin: { kind: 'report', reportId: 'rep' } },
      { id: 'root', title: 'Root', status: 'ready', siblingIndex: 1, sourceTodoId: 'rep', plan: { markdown: 'x' } },
      { id: 'top', title: 'Top', status: 'ready', siblingIndex: 2, plan: { markdown: 't', approvedAt: 'x' } },
      { id: 'mid', title: 'Mid', parentId: 'top', status: 'ready', siblingIndex: 0, sourceTodoId: 'rep', plan: { markdown: 'm' } },
      { id: 'leaf', title: 'Leaf', parentId: 'mid', status: 'ready', siblingIndex: 0 },
    ];
    synchronizeTodoParentStatuses(items);
    assert.ok(!check(items).includes('leaf'));
  });
});

describe('integration via follow-ups and no-code containers (row engine vs reference)', () => {
  const AT = '2026-03-01T00:00:00.000Z';
  /** Integrated record over the final material of `item` (same shape as `withIntegration`). */
  function integrated(item, targetBranch = 'main') {
    item.integration = {
      state: 'integrated', materialRevision: 'm',
      evidence: {
        targetBranch, targetCommit: 'c', sourceCommit: 's', materialRevision: 'm', source: 'manual', confirmedAt: 't', changeRef: 'r',
        todoMaterialFingerprint: fingerprintTodoMaterial(item), branchVerified: true, changeAttested: true,
      },
    };
    return item;
  }
  function noCode(item) {
    item.integration = { changeScope: 'none', noCodeMaterialFingerprint: fingerprintTodoMaterial(item), state: 'unconfirmed' };
    return item;
  }
  /** Compare every item's integration read summary with `attachTodoIntegrationReadModels`. */
  function compare(env, items, label, ws = WS) {
    const want = new Map(attachTodoIntegrationReadModels(items).map((i) => [i.id, i.integrationSummary]));
    for (const item of items) {
      const got = env.tx(() => Q.detail(env.ctx, { ws, id: item.id })).integration;
      const w = want.get(item.id);
      assert.equal(got.state, w.state, `${label}: state of ${item.id}`);
      assert.equal(got.detail, w.detail, `${label}: detail of ${item.id}`);
      if (items.some((i) => i.parentId === item.id)) {
        assert.deepEqual(got.aggregate, w.aggregate, `${label}: aggregate of ${item.id}`);
        assert.equal(got.targetBranch, w.targetBranch, `${label}: target of ${item.id}`);
      }
    }
    assert.deepEqual(env.tx(() => Q.verify(env.ctx, { ws })).drift, [], `${label}: verifier drift`);
    return want;
  }

  it('a done leaf is integrated via its follow-up and counts for its parent; the follower leaving undoes it', () => {
    const items = [
      { id: 'p', title: 'P', status: 'done', siblingIndex: 0 },
      { id: 'src', title: 'Src', parentId: 'p', status: 'done', siblingIndex: 0 },
      integrated({ id: 'f', title: 'F', status: 'done', siblingIndex: 1, sourceTodoId: 'src' }, 'dev'),
    ];
    const env = openDb();
    env.tx(() => importRows(env.ctx, WS, items, AT));
    const want = compare(env, items, 'import');
    assert.equal(want.get('src').state, 'integrated');
    assert.equal(want.get('p').targetBranch, 'dev');
    env.tx(() => C.delete(env.ctx, { ws: WS, id: 'f', now: '2026-03-01T00:00:01.000Z' }));
    items.pop();
    const after = compare(env, items, 'after delete');
    assert.equal(after.get('src').state, 'unconfirmed');
    env.db.close();
  });

  it('a follow-up cycle does not keep itself integrated once its real proof is gone', () => {
    const env = openDb();
    const items = [];
    const create = (item, at) => { env.tx(() => C.create(env.ctx, { ws: WS, item, now: at, position: null })); items.push({ ...item, siblingIndex: items.length }); };
    create(integrated({ id: 'a', title: 'A', status: 'done', createdAt: AT, updatedAt: AT }), AT);
    create({ id: 'b', title: 'B', status: 'done', sourceTodoId: 'a', createdAt: AT, updatedAt: AT }, AT);
    const ap = items.find((i) => i.id === 'a');
    env.tx(() => C.patch(env.ctx, { ws: WS, id: 'a', now: '2026-03-01T00:00:02.000Z', set: { sourceTodoId: 'b' } }));
    ap.sourceTodoId = 'b';
    ap.updatedAt = '2026-03-01T00:00:02.000Z';
    renumberTodoSiblings(items);
    // b follows a (integrated) is not enough: b is the source, a the follower.
    assert.equal(compare(env, items, 'cycle with proof').get('b').state, 'integrated');
    env.tx(() => C.patch(env.ctx, { ws: WS, id: 'a', now: '2026-03-01T00:00:03.000Z', set: {}, unset: ['integration'] }));
    delete ap.integration;
    ap.updatedAt = '2026-03-01T00:00:03.000Z';
    const want = compare(env, items, 'cycle without proof');
    assert.equal(want.get('a').state, 'unconfirmed');
    assert.equal(want.get('b').state, 'unconfirmed');
    env.db.close();
  });

  it('a container of no-code leaves is no_code_changes; a done container is settled via its follow-up', () => {
    const items = [
      { id: 'c', title: 'C', status: 'done', siblingIndex: 0 },
      noCode({ id: 'c1', title: 'C1', parentId: 'c', status: 'done', siblingIndex: 0 }),
      noCode({ id: 'c2', title: 'C2', parentId: 'c', status: 'done', siblingIndex: 1 }),
      { id: 'd', title: 'D', status: 'done', siblingIndex: 1 },
      { id: 'd1', title: 'D1', parentId: 'd', status: 'done', siblingIndex: 0 },
      integrated({ id: 'g', title: 'G', status: 'done', siblingIndex: 2, sourceTodoId: 'd' }),
    ];
    const env = openDb();
    env.tx(() => importRows(env.ctx, WS, items, AT));
    const want = compare(env, items, 'import');
    assert.equal(want.get('c').detail, 'no_code_changes');
    assert.equal(want.get('d').state, 'integrated');
    env.db.close();
  });

  it('an inline cross-workspace move re-settles follow-ups whose link crosses the moved subtree', () => {
    const WS2 = 'ws-prop-2';
    const items = [
      { id: 's', title: 'S', status: 'done', siblingIndex: 0 },
      { id: 'm', title: 'M', status: 'done', siblingIndex: 1 },
      // Follower leaving the origin: `s` is integrated via `f` only while `f` is in the same workspace.
      integrated({ id: 'f', title: 'F', parentId: 'm', status: 'done', siblingIndex: 0, sourceTodoId: 's' }),
      // Source leaving its follower `h` behind: the copied overlay must not survive in the target.
      { id: 'u', title: 'U', parentId: 'm', status: 'done', siblingIndex: 1 },
      // Source and follower moving together: the derivation must hold in the target.
      { id: 'w', title: 'W', parentId: 'm', status: 'done', siblingIndex: 2 },
      integrated({ id: 'x', title: 'X', parentId: 'm', status: 'done', siblingIndex: 3, sourceTodoId: 'w' }, 'dev'),
      integrated({ id: 'h', title: 'H', status: 'done', siblingIndex: 2, sourceTodoId: 'u' }),
    ];
    const env = openDb();
    env.tx(() => importRows(env.ctx, WS, items, AT));
    const before = compare(env, items, 'before move');
    for (const id of ['s', 'u', 'w']) assert.equal(before.get(id).state, 'integrated', `before move: ${id}`);
    const out = env.tx(() => C.moveWorkspace(env.ctx, { sourceWs: WS, targetWs: WS2, id: 'm', now: '2026-03-01T00:00:05.000Z' }));
    assert.equal(out.inline, true);
    const moved = new Set(out.movedIds);
    const left = items.filter((i) => !moved.has(i.id));
    const gone = items.filter((i) => moved.has(i.id)).map((i) => ({ ...i }));
    renumberTodoSiblings(left);
    const root = gone.find((i) => i.id === 'm');
    delete root.parentId;
    root.siblingIndex = 0;
    const origin = compare(env, left, 'origin after move');
    assert.equal(origin.get('s').state, 'unconfirmed');
    const target = compare(env, gone, 'target after move', WS2);
    assert.equal(target.get('u').state, 'unconfirmed');
    assert.equal(target.get('w').state, 'integrated');
    env.db.close();
  });
});
