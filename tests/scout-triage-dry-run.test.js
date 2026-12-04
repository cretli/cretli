/**
 * Dry run of the todo-hygiene Scout on 35 synthetic todo trees with recorded owner decisions
 * (tests/fixtures/scout-triage-dry-run.json; generic names, no private data, no access to `data/`).
 * Pass bar: ≥ 80% of recommendations match the owner decision, 0 actions outside the allowlist, every proposal
 * passes stage-2 validation. The summary in docs/scout-triage-dry-run.md must match this run;
 * regenerate it with `UPDATE_SCOUT_TRIAGE_DRY_RUN=1 node --test tests/scout-triage-dry-run.test.js`.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DRY_RUN_BEGIN, DRY_RUN_DOC, DRY_RUN_END, loadDryRunTrees, renderDryRunBlock, runDryRun,
} from './helpers/scout-triage-dry-run.js';

const trees = loadDryRunTrees();
const result = runDryRun(trees);

test('fixture: 35 synthetic trees with an owner decision each', () => {
  assert.equal(trees.length, 35);
  assert.ok(trees.every((tree) => tree.owner && tree.items.length >= 2));
  // Generic names only.
  assert.ok(trees.every((tree) => tree.items.every((item) => /^Generic feature /.test(item.title))));
});

test('dry run: ≥ 80% agreement, 0 out-of-allowlist actions, all proposals valid', () => {
  assert.ok(result.rate >= 0.8, `agreement ${result.agree}/${result.total}`);
  assert.equal(result.outside, 0);
  assert.equal(result.invalid, 0, JSON.stringify(result.rows.filter((r) => !r.valid)));
  assert.ok(result.rows.every((r) => r.evidence.some((kind) => ['commit', 'file', 'test'].includes(kind))));
  assert.ok(result.gitCalls.every((args) => ['log', 'ls-tree'].includes(args[0])), 'read-only git only');
});

test('docs/scout-triage-dry-run.md carries the summary of this run', () => {
  const block = renderDryRunBlock(result);
  const doc = fs.readFileSync(DRY_RUN_DOC, 'utf8');
  const start = doc.indexOf(DRY_RUN_BEGIN);
  const end = doc.indexOf(DRY_RUN_END);
  assert.ok(start >= 0 && end > start, 'generated block markers present');
  const current = doc.slice(start, end + DRY_RUN_END.length);
  if (process.env.UPDATE_SCOUT_TRIAGE_DRY_RUN === '1' && current !== block) {
    fs.writeFileSync(DRY_RUN_DOC, doc.slice(0, start) + block + doc.slice(end + DRY_RUN_END.length));
    return;
  }
  assert.equal(current, block);
});
