import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  TEST_QUARANTINE_MAX_ENTRIES,
  isTestFileQuarantined,
  normalizeTestQuarantine,
  partitionTestQuarantine,
  resolveQuarantinedVerifyIds,
  validateTestQuarantineInput,
} from '../lib/test-quarantine.js';
import { normalizeWorkspaceWatcherPolicy } from '../lib/persist/workspace-watchers-persist.js';
import { applyWorkspaceWatcherPatch } from '../lib/workspace-watcher-control.js';
import { buildVerifyClassificationFields, classifyReviewVerify } from '../lib/review-verify-baseline.js';
import { createJobQueue, createQueuedVerifyRunner } from '../lib/job-queue/index.js';
import { createTempRepo, tempDir } from './helpers/temp-git-repo.js';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');

test('policy: testQuarantine defaults to [], drops invalid entries, dedupes and caps the list', () => {
  assert.deepEqual(normalizeWorkspaceWatcherPolicy({}).testQuarantine, []);
  const many = Array.from({ length: TEST_QUARANTINE_MAX_ENTRIES + 10 }, (_, i) => ({ id: `t${i}`, reason: 'load' }));
  assert.equal(normalizeTestQuarantine(many).length, TEST_QUARANTINE_MAX_ENTRIES);
  const normalized = normalizeWorkspaceWatcherPolicy({
    testQuarantine: [
      { id: 'todo-ref', reason: 'flaky under load', fixTodoId: 'abc', addedAt: '2026-11-01T00:00:00Z', expiresAt: 'not-a-date' },
      { id: 'todo-ref', reason: 'duplicate' },
      { id: './tests/x.test.js', reason: '  spec path  ' },
      { id: 'no-reason' },
      { reason: 'no id' },
      'junk',
    ],
  }).testQuarantine;
  assert.deepEqual(normalized, [
    { id: 'todo-ref', reason: 'flaky under load', fixTodoId: 'abc', addedAt: '2026-11-01T00:00:00.000Z' },
    { id: 'tests/x.test.js', reason: 'spec path', addedAt: '' },
  ]);
});

test('policy: strict patch validation (reason required, ISO dates, cap) and addedAt stamped at patch time', () => {
  assert.equal(validateTestQuarantineInput([{ id: 'a', reason: 'r' }]), '');
  assert.match(validateTestQuarantineInput('a'), /must be an array/);
  assert.match(validateTestQuarantineInput([{ id: 'a' }]), /reason is required/);
  assert.match(validateTestQuarantineInput([{ reason: 'r' }]), /id is required/);
  assert.match(validateTestQuarantineInput([{ id: 'a', reason: 'r' }, { id: 'a', reason: 'r' }]), /duplicates/);
  assert.match(validateTestQuarantineInput([{ id: 'a', reason: 'r', expiresAt: 'tomorrow' }]), /ISO date/);
  assert.match(validateTestQuarantineInput(Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, reason: 'r' }))), /at most 50/);

  const dataDir = tempDir('cretli-quarantine-data-');
  const repo = createTempRepo();
  try {
    assert.throws(
      () => applyWorkspaceWatcherPatch({ dataDir, workspaceFolder: repo.dir, patch: { policy: { testQuarantine: [{ id: 'a' }] } } }),
      (error) => /** @type {any} */ (error).code === 'VALIDATION' && /reason is required/.test(String(/** @type {any} */ (error).message)),
    );
    const row = /** @type {any} */ (applyWorkspaceWatcherPatch({
      dataDir,
      workspaceFolder: repo.dir,
      patch: { policy: { testQuarantine: [{ id: 'todo-ref', reason: 'flaky under PW_WORKERS=8', expiresAt: '2027-01-01T00:00:00Z' }] } },
    }));
    assert.equal(row.policy.testQuarantine.length, 1);
    assert.equal(row.policy.testQuarantine[0].id, 'todo-ref');
    assert.equal(row.policy.testQuarantine[0].expiresAt, '2027-01-01T00:00:00.000Z');
    assert.ok(Number.isFinite(Date.parse(row.policy.testQuarantine[0].addedAt)), 'addedAt stamped');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('expired entries are ignored and reported; ids match by catalog id or spec path', () => {
  const entries = [
    { id: 'a', reason: 'r' },
    { id: 'tests/b.test.js', reason: 'r' },
    { id: 'c', reason: 'r', expiresAt: '2026-11-01T00:00:00Z' },
  ];
  const catalog = { a: 'tests/a.test.js', b: 'tests/b.test.js', c: 'tests/c.test.js' };
  const { active, expired } = partitionTestQuarantine(entries, { now: NOW });
  assert.deepEqual(active.map((e) => e.id), ['a', 'tests/b.test.js']);
  assert.deepEqual(expired.map((e) => e.id), ['c']);
  assert.deepEqual(resolveQuarantinedVerifyIds({ entries, ids: ['a', 'b', 'c'], catalog, now: NOW }), { quarantineIds: ['a', 'b'], expiredIds: ['c'] });
  assert.equal(isTestFileQuarantined({ entries, file: 'tests/a.test.js', catalog, now: NOW }), true);
  assert.equal(isTestFileQuarantined({ entries, file: 'tests/c.test.js', catalog, now: NOW }), false);
});

test('classification: a quarantined FAIL is never a new failure', async () => {
  let reruns = 0;
  const out = await classifyReviewVerify({
    raw: { ok: false, results: [{ id: 'q', ok: false }, { id: 'p', ok: true }] },
    quarantineIds: ['q'],
    rerun: async () => { reruns += 1; return { ok: false }; },
  });
  assert.equal(out.status, 'passed');
  assert.deepEqual(out.newFailures, []);
  assert.deepEqual(out.quarantined, [{ id: 'q', ok: false, attempts: 2 }], 'retry=1 for a quarantined id the runner did not retry');
  assert.equal(reruns, 1);
  // Runner-flagged quarantine rows are not rerun again.
  const flagged = await classifyReviewVerify({
    raw: { ok: false, results: [{ id: 'q', ok: false, quarantined: true, attempts: 2 }] },
    rerun: async () => { throw new Error('must not rerun'); },
  });
  assert.equal(flagged.status, 'passed');
  assert.deepEqual(flagged.quarantined, [{ id: 'q', ok: false, attempts: 2 }]);
  const persisted = buildVerifyClassificationFields(flagged, { results: [] });
  assert.deepEqual(persisted.quarantined, [{ id: 'q', ok: false, attempts: 2 }]);
});

test('classification: an expired quarantine entry is treated normally (blocks) and reported as expired', async () => {
  const entries = [{ id: 'q', reason: 'r', expiresAt: '2026-11-01T00:00:00Z' }];
  const resolved = resolveQuarantinedVerifyIds({ entries, ids: ['q'], catalog: { q: 'tests/q.test.js' }, now: NOW });
  const out = await classifyReviewVerify({
    raw: { ok: false, results: [{ id: 'q', ok: false }] },
    quarantineIds: resolved.quarantineIds,
    quarantineExpiredIds: resolved.expiredIds,
    rerun: async () => ({ ok: false }),
  });
  assert.equal(out.status, 'failed');
  assert.deepEqual(out.newFailures, ['q']);
  assert.deepEqual(out.quarantined, []);
  assert.deepEqual(out.quarantineExpired, ['q']);
});

test('classification: PASS on the isolated retry is a flaky failure with source retry; a second FAIL stays failing', async () => {
  /** @type {string[]} */
  const reran = [];
  const out = await classifyReviewVerify({
    raw: { ok: false, results: [{ id: 'flaky', ok: false }, { id: 'broken', ok: false }] },
    rerun: async (id) => { reran.push(id); return { ok: id === 'flaky' }; },
  });
  assert.deepEqual(reran, ['flaky', 'broken'], 'each failure is retried exactly once');
  assert.deepEqual(out.flakyRetryIds, ['flaky']);
  assert.ok(out.flakyFailures.includes('flaky'));
  assert.deepEqual(out.newFailures, ['broken']);
  assert.equal(out.status, 'failed');
  // Only a retried flake: the verify passes without any baseline work.
  const onlyFlaky = await classifyReviewVerify({
    raw: { ok: false, results: [{ id: 'flaky', ok: false, retried: true, retryOk: true }] },
    rerun: async () => { throw new Error('runner already retried'); },
  });
  assert.equal(onlyFlaky.status, 'passed');
  assert.deepEqual(onlyFlaky.flakyFailures, ['flaky']);
  assert.deepEqual(onlyFlaky.flakyRetryIds, ['flaky']);
  // An expired budget skips the retry: the failure stands.
  const noBudget = await classifyReviewVerify({
    raw: { ok: false, results: [{ id: 'x', ok: false }] },
    budgetMs: 0,
    rerun: async () => ({ ok: true }),
  });
  assert.deepEqual(noBudget.newFailures, ['x']);
  assert.deepEqual(noBudget.flakyRetryIds, []);
});

test('queued runner: quarantined ids run after the pool, one at a time, with retry=1', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-runner-'));
  fs.mkdirSync(path.join(root, 'tests'));
  for (const name of ['a', 'q', 'f']) fs.writeFileSync(path.join(root, 'tests', `${name}.test.js`), '\n');
  const catalog = { a: 'tests/a.test.js', q: 'tests/q.test.js', f: 'tests/f.test.js' };
  const queue = createJobQueue({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-queue-')), concurrency: 4 });
  /** @type {string[]} */
  const calls = [];
  let fRuns = 0;
  const runner = createQueuedVerifyRunner({
    queue,
    resolveCatalog: () => catalog,
    runStep: async ({ ids }) => {
      const id = ids[0];
      calls.push(id);
      // q always fails; f fails on its first run only (a load flake).
      const ok = id === 'a' || (id === 'f' && (fRuns += 1) > 1);
      return { ok, output: '', dataDir: '', results: [{ id, ok, durationMs: 1, outputTail: '' }] };
    },
  });
  try {
    const out = await runner({ ids: ['a', 'q', 'f'], projectRoot: root, mode: 'integration', quarantineIds: ['q'] });
    assert.equal(out.ok, false, 'raw outcome stays honest');
    assert.deepEqual(calls.slice(-2), ['q', 'q'], 'quarantined id runs last, twice');
    assert.equal(calls.filter((id) => id === 'f').length, 2, 'a pool failure gets one retry');
    const byId = Object.fromEntries(out.results.map((r) => [r.id, r]));
    assert.deepEqual([byId.q.quarantined, byId.q.attempts, byId.q.ok], [true, 2, false]);
    assert.deepEqual([byId.f.ok, byId.f.retried, byId.f.retryOk], [false, true, true]);
    const classified = await classifyReviewVerify({ raw: out, quarantineIds: ['q'] });
    assert.equal(classified.status, 'passed');
    assert.deepEqual(classified.flakyRetryIds, ['f']);
    assert.deepEqual(classified.quarantined, [{ id: 'q', ok: false, attempts: 2 }]);
  } finally {
    queue.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('settings: read-only quarantine card shows counts, expired entries and escapes ids (en + pl keys)', async () => {
  const { renderTestQuarantineCard } = await import('../app_front/features/settings/watcher/panelView.js');
  const { en } = await import('../app_front/i18n/en.js');
  const { pl } = await import('../app_front/i18n/pl.js');
  const html = renderTestQuarantineCard([
    { id: '<script>', reason: 'load', expiresAt: '2026-11-01T00:00:00.000Z' },
    { id: 'todo-ref', reason: 'flaky', fixTodoId: 'fix-1' },
  ], NOW);
  assert.match(html, /1 active · 1 expired/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /fix todo fix-1/);
  assert.match(renderTestQuarantineCard(undefined, NOW), /No quarantined tests\./);
  for (const key of ['watcherQuarantineTitle', 'watcherQuarantineCounts', 'watcherQuarantineEmpty', 'watcherQuarantineFixTodo', 'watcherQuarantineExpires', 'watcherQuarantineExpired', 'watcherQuarantineHint']) {
    assert.equal(typeof en.settings[key], 'string', `en.settings.${key}`);
    assert.equal(typeof pl.settings[key], 'string', `pl.settings.${key}`);
  }
});
